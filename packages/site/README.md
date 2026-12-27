# Tasdiq marketing site

The landing page follows a refund agent through two jumps. Each fence represents
a required tool call. The Theme menu switches the lettering, glaze, lighting and
fences. Link to a theme with `#celadon` (default), `#delft`, `#garnet` or `#night`.

From the repository root, run `bun install --frozen-lockfile`, then choose a command.

```sh
bun run --cwd packages/site dev
bun run --cwd packages/site build
bun run --cwd packages/site preview
```

Dev and preview use `http://127.0.0.1:8735`. Refresh after editing in dev.
The root build also produces `packages/site/dist/index.html`. Open that file
directly or deploy the directory to a static host.

Edit the copy and palette in `index.html`. The build inlines Three.js and the
horse model. Google Fonts supplies Besley and Red Hat Mono with system fallbacks.
In `src/scene/`, `main.js` sets the scroll timing, `shots.js` frames each scene,
and `motion.js` places the horse and rails. Reduced motion uses still poses.
The copy stays readable without WebGL.

The porcelain model uses the rig and animation clips from
[Horse by Quaternius](https://poly.pizza/m/qvTrSG9pZF), released under CC0 1.0.
The sculpt, hooves and shadow mesh are custom. The build includes the Three.js
MIT license in the HTML.
