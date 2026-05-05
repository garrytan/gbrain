/**
 *  @license MIT
 *  @opengraphplus/tailwind v0.1.0
 *  https://www.npmjs.com/package/@opengraphplus/tailwind
 *
 *  Vendored verbatim. The Phoenix asset pipeline doesn't have an npm
 *  workflow (see assets/vendor/{daisyui,heroicons}.js for the same
 *  pattern); to update, re-fetch the tarball and overwrite this file.
 */

import plugin from "tailwindcss/plugin";

export default plugin(function ({ addVariant }) {
  // Base variant - targets any OpenGraph render
  addVariant("ogplus", ":where([data-ogplus]) &");

  // Provider-specific variants
  addVariant("ogplus-linkedin", ':where([data-ogplus="linkedin"]) &');
  addVariant("ogplus-twitter", ':where([data-ogplus="twitter"]) &');
  addVariant("ogplus-facebook", ':where([data-ogplus="facebook"]) &');
  addVariant("ogplus-discord", ':where([data-ogplus="discord"]) &');
  addVariant("ogplus-whatsapp", ':where([data-ogplus="whatsapp"]) &');
  addVariant("ogplus-apple", ':where([data-ogplus="apple"]) &');
  addVariant("ogplus-bluesky", ':where([data-ogplus="bluesky"]) &');
});
