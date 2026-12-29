**Moving, exporting and converting keep what a page holds.**

### Fixed
- **An export comes back whole.** `gbrain import` of gbrain's own export now brings back pages named like files it otherwise leaves out, such as `log`, `index` or `vendor/x`. Before, they stayed out without a word. This works for older exports too: import the folder again. Your own folders are filtered as before. (#11919)
