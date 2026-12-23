# Kestrel Mobile Web Edition — first integration build

## What changed
- Keeps the extracted React interface and original CSS/assets.
- Fixes asset URLs for GitHub Pages subpaths (`./assets/...`).
- Loads `kestrel-web-audio.js` before the application bundle.
- Provides a browser-side `window.KestrelNativeAudio` compatibility bridge backed by Web Audio API.
- Implements basic synth playback, PCM sample loading/playback, drum triggering, transport scheduling, mixer controls, EQ/filter, reverb, delay, compressor, chorus, saturation, meters/spectrum, and WAV download export.

## Deploy
Upload the contents of this ZIP to the repository root (not the ZIP itself), preserving the `assets/` folder. For GitHub Pages at `https://USER.github.io/REPO/`, the relative paths are required.

## Important first-build limits
This is an integration prototype, not a verified parity replacement for the native C++ engine. Some advanced synth parameters, sampler time-stretch/loop behavior, effect parameter mappings, MIDI hardware details, and full native offline-render fidelity still need comparison against real project files and testing on Chrome Android. Browser audio must be started by a user gesture. Background playback may be suspended by Android.
