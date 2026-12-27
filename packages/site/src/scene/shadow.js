/**
 * Floor shadows from a real area light.
 *
 * A shadow map cannot give a contact that is sharp at the hoof and soft at the head, so this draws the casters flat onto
 * the floor once per point on the light and averages the results. Each caster is one instanced draw: instance i is
 * projected along ray i and written at its own depth, a little nearer than instance i - 1. With a LESS depth test a
 * texel can then be darkened once per ray however many triangles overlap there. That gives a true penumbra, no acne
 * and no bias to tune, for two draw calls per caster.
 */
import * as THREE from 'three';

const casterVertex = /* glsl */ `
  #include <common>
  #include <skinning_pars_vertex>
  uniform vec2 rays[ RAYS ];   // floor offset per unit of height, one per light sample
  uniform vec4 region;         // center x, center z, half width, half depth
  uniform float layer;         // casters in one target get their own depth range so they never hide each other
  void main() {
    #include <skinbase_vertex>
    #include <begin_vertex>
    #include <skinning_vertex>
    vec3 world = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
    vec2 hit = world.xz + rays[ gl_InstanceID ] * max( world.y, 0.0 );
    float slot = ( float( gl_InstanceID ) + 1.0 ) / float( RAYS + 1 );
    gl_Position = vec4( ( hit - region.xy ) / region.zw, 0.9 - 0.45 * ( layer + slot ), 1.0 );
  }`;

const casterMaterial = (rays, layer, channel) =>
  new THREE.ShaderMaterial({
    defines: { RAYS: rays.length },
    uniforms: {
      rays: { value: rays },
      region: { value: new THREE.Vector4() },
      layer: { value: layer },
      ink: { value: channel.clone().multiplyScalar(1 / rays.length) },
    },
    vertexShader: casterVertex,
    fragmentShader: 'uniform vec4 ink; void main() { gl_FragColor = ink; }',
    side: THREE.DoubleSide,
    transparent: true,
    depthFunc: THREE.LessDepth,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneFactor,
  });

/** Evenly spread points on a disk. */
const disk = (n, radius) =>
  Array.from({ length: n }, (_, i) => {
    const r = radius * Math.sqrt((i + 0.5) / n),
      a = i * 2.399963;

    return new THREE.Vector2(Math.cos(a) * r, Math.sin(a) * r);
  });

const isShown = (object) => {
  for (let o = object; o; o = o.parent) if (!o.visible) return false;

  return true;
};

/**
 * toLight: direction to the key light. softness: angular radius of the light in radians.
 * Returns { floor, addCaster, update }. Add floor to the scene and call update before drawing it.
 */
function createFloorShadow({
  toLight,
  softness,
  color,
  keyOpacity,
  ambientOpacity,
  resolution,
  samples,
}) {
  const dir = toLight.clone().normalize();

  const side = new THREE.Vector3(0, 1, 0).cross(dir).normalize(),
    up = dir.clone().cross(side);

  const offset = (v) => new THREE.Vector2(-v.x / v.y, -v.z / v.y);

  const keyRays = disk(samples, Math.tan(softness)).map((p) =>
    offset(dir.clone().addScaledVector(side, p.x).addScaledVector(up, p.y)),
  );

  // The sky: rays within about 55 degrees of straight up. It is what makes the ground go dark under the belly.
  const skyRays = disk(samples, 0.82).map((p) =>
    offset(new THREE.Vector3(p.x, Math.sqrt(1 - p.lengthSq()), p.y)),
  );

  const target = (w, samplesPerTexel, options) =>
    new THREE.WebGLRenderTarget(w, w, {
      samples: samplesPerTexel,
      depthBuffer: samplesPerTexel > 0,
      generateMipmaps: false,
      ...options,
    });

  const key = target(resolution, 4, {
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
    }),
    sky = target(resolution / 4, 4),
    blurA = target(resolution / 4, 0),
    blurB = target(resolution / 4, 0);

  const stage = { key: new THREE.Scene(), sky: new THREE.Scene() },
    camera = new THREE.Camera(),
    materials = [];

  const quad = new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2),
    new THREE.ShaderMaterial({
      uniforms: { map: { value: null }, stepBy: { value: new THREE.Vector2() } },
      vertexShader:
        'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }',
      fragmentShader: /* glsl */ `
      uniform sampler2D map; uniform vec2 stepBy; varying vec2 vUv;
      void main() {
        vec4 sum = vec4( 0.0 ); float total = 0.0;
        for ( int i = -9; i <= 9; i ++ ) { float w = exp( - float( i * i ) / 32.0 ); sum += w * texture2D( map, vUv + stepBy * float( i ) ); total += w; }
        gl_FragColor = sum / total;
      }`,
      depthTest: false,
      depthWrite: false,
    }),
  );

  quad.frustumCulled = false;
  const blurScene = new THREE.Scene().add(quad);

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2),
    new THREE.ShaderMaterial({
      uniforms: {
        keyMap: { value: key.texture },
        skyMap: { value: blurB.texture },
        tint: { value: color },
        amount: { value: new THREE.Vector2(keyOpacity, ambientOpacity) },
        texel: { value: new THREE.Vector2(1 / key.width, 1 / key.height) },
        fogRange: { value: new THREE.Vector2(1e5, 1e6) },
      },
      vertexShader:
        'varying vec2 vUv; varying float vDepth; void main() { vUv = vec2( uv.x, 1.0 - uv.y ); vec4 p = modelViewMatrix * vec4( position, 1.0 ); vDepth = - p.z; gl_Position = projectionMatrix * p; }',
      fragmentShader: /* glsl */ `
      #include <common>
      uniform sampler2D keyMap, skyMap; uniform vec3 tint; uniform vec2 amount, texel, fogRange; varying vec2 vUv; varying float vDepth;
      void main() {
        // Two reads of the same shadow. Near a hoof they differ, and the crisp one is right. Far from the ground they agree
        // to within the steps between light samples, and the soft one hides those steps.
        vec4 crisp = vec4( 0.0 ), soft = vec4( 0.0 );
        for ( int y = -1; y <= 1; y ++ ) for ( int x = -1; x <= 1; x ++ ) {
          vec2 at = vec2( x, y ); float w = ( 2.0 - abs( at.x ) ) * ( 2.0 - abs( at.y ) ) / 16.0;
          crisp += w * textureLod( keyMap, vUv + texel * at * 1.6, 0.0 );
          soft += w * textureLod( keyMap, vUv + texel * at * 13.0, 3.6 );
        }
        vec4 k = min( mix( soft, crisp, smoothstep( 0.03, 0.11, abs( crisp - soft ) ) ), 1.0 );
        vec4 s = min( texture2D( skyMap, vUv ), 1.0 );
        // r is the horse, g the fences.
        float lit = ( 1.0 - amount.x * ( 1.0 - ( 1.0 - k.r ) * ( 1.0 - k.g ) ) ) * ( 1.0 - amount.y * ( 1.0 - ( 1.0 - s.r ) * ( 1.0 - s.g ) ) );
        vec2 edge = smoothstep( 0.0, 0.08, vUv ) * smoothstep( 0.0, 0.08, 1.0 - vUv );
        float a = ( 1.0 - lit ) * edge.x * edge.y * ( 1.0 - smoothstep( fogRange.x, fogRange.y, vDepth ) );
        gl_FragColor = vec4( tint, a + ( rand( gl_FragCoord.xy ) - 0.5 ) / 255.0 * step( 0.001, a ) );
        #include <colorspace_fragment>
      }`,
      transparent: true,
      depthWrite: false,
    }),
  );

  floor.renderOrder = -1;
  floor.frustumCulled = false;

  /** source is a Mesh or SkinnedMesh already in the scene. channel 0 is the horse, 1 the fences. layer orders the depth ranges, 0 to 2. */
  function addCaster(source, channel, layer = channel, geometry = source.geometry) {
    const ink = channel ? new THREE.Vector4(0, 1, 0, 0) : new THREE.Vector4(1, 0, 0, 0);
    [
      ['key', keyRays],
      ['sky', skyRays],
    ].forEach(([name, rays]) => {
      const g = new THREE.InstancedBufferGeometry();
      g.index = geometry.index;
      g.instanceCount = rays.length;

      for (const a of ['position', 'skinIndex', 'skinWeight'])
        if (geometry.attributes[a]) g.setAttribute(a, geometry.attributes[a]);
      const material = casterMaterial(rays, layer, ink);

      const proxy = source.isSkinnedMesh
        ? new THREE.SkinnedMesh(g, material)
        : new THREE.Mesh(g, material);

      if (source.isSkinnedMesh) proxy.bind(source.skeleton, source.bindMatrix);
      proxy.frustumCulled = false;
      proxy.matrixAutoUpdate = proxy.matrixWorldAutoUpdate = false;
      proxy.renderOrder = layer; // depth ranges only work if the nearer range draws last
      proxy.userData.source = source;
      materials.push(material);
      stage[name].add(proxy);
    });
  }

  /** Draw the shadows that fall inside a rectangle around x, z. side is half its width, half half its length along Z. */
  function update(renderer, x, z, side, half) {
    // Move in whole texels so a resting shadow does not shimmer while the camera travels.
    const whole = (v, size) => (Math.round(((v / size) * key.width) / 2) * size * 2) / key.width,
      cx = whole(x, side),
      cz = whole(z, half);

    floor.position.set(cx, 0, cz);
    floor.scale.set(side, 1, half);
    floor.updateMatrixWorld();

    for (const m of materials) m.uniforms.region.value.set(cx, cz, side, half);

    const previous = renderer.getRenderTarget(),
      clear = renderer.getClearColor(new THREE.Color()),
      alpha = renderer.getClearAlpha();

    renderer.setClearColor(0x000000, 0);

    for (const [name, output] of [
      ['key', key],
      ['sky', sky],
    ]) {
      for (const proxy of stage[name].children) {
        const { source } = proxy.userData;
        // A shadow reaches about ten units past its caster, so anything farther out than that cannot matter.
        const { elements: e } = source.matrixWorld;
        proxy.visible =
          isShown(source) && Math.abs(e[12] - cx) < side + 10 && Math.abs(e[14] - cz) < half + 10;
        proxy.matrixWorld.copy(source.matrixWorld);

        if (proxy.isSkinnedMesh) proxy.bindMatrixInverse.copy(source.bindMatrixInverse);
      }

      renderer.setRenderTarget(output);
      renderer.clear();
      renderer.render(stage[name], camera);
    }

    const u = quad.material.uniforms;

    for (const [from, to, dx, dy] of [
      [sky, blurA, 1.3 / sky.width, 0],
      [blurA, blurB, 0, 1.3 / sky.height],
    ]) {
      u.map.value = from.texture;
      u.stepBy.value.set(dx, dy);
      renderer.setRenderTarget(to);
      renderer.render(blurScene, camera);
    }

    renderer.setRenderTarget(previous);
    renderer.setClearColor(clear, alpha);
  }

  return { floor, addCaster, update };
}

export { createFloorShadow };
