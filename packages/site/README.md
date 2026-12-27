# Tasdiq marketing site

The landing page follows a refund agent through two jumps. Each fence represents
a required tool call. The header swatch opens the palette and typeface picker.
Night with Georgia is the default. Share a pairing by copying the address, for
example `#juniper/space` or `#aubergine/fraunces`. Palette-only links also work.

From the repository root, run `bun install --frozen-lockfile`, then choose a command.

```sh
bun run --cwd packages/site dev
bun run --cwd packages/site build
bun run --cwd packages/site preview
```

Dev and preview use `http://127.0.0.1:8735`. Refresh after editing in dev.
The root build also produces `packages/site/dist/index.html`. Open that file
directly or deploy the directory to a static host.

Edit the copy in `index.html` and shared palettes and typefaces in
`../web/src/appearance/`. The build embeds Three.js, the model and the same
Latin font files as the dashboard. Georgia uses the system font.
In `src/scene/`, `main.js` sets the scroll timing, `shots.js` frames each scene,
and `motion.js` places the horse and rails. Reduced motion uses still poses.
The copy stays readable without WebGL.

The porcelain model uses the rig and animation clips from
[Horse by Quaternius](https://poly.pizza/m/qvTrSG9pZF), released under CC0 1.0.
The sculpt, hooves and shadow mesh are custom. The build includes the Three.js
MIT license in the HTML.
