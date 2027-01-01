// AUTO-GENERATED — do not edit by hand.
// Run `bun run scripts/build-admin-embedded.ts` to regenerate.
// Source: admin/dist/.
//
// Bun resolves the file: imports to a path that works at runtime even
// inside a compiled binary (`bun build --compile`). The manifest maps
// the request path the express handler sees to (resolved-path, mime).

// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_0_assets_index_BeQOnwwi_js from '../admin/dist/assets/index-BeQOnwwi.js' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_1_assets_index_CHMeYprt_css from '../admin/dist/assets/index-CHMeYprt.css' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_2_assets_index_RIJR5MJD_js from '../admin/dist/assets/index-RIJR5MJD.js' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_3_assets_pay_CSajqvgI_css from '../admin/dist/assets/pay-CSajqvgI.css' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_4_assets_pay_Ck0kBzYp_js from '../admin/dist/assets/pay-Ck0kBzYp.js' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_5_fonts_OFL_Inter_txt from '../admin/dist/fonts/OFL-Inter.txt' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_6_fonts_OFL_JetBrainsMono_txt from '../admin/dist/fonts/OFL-JetBrainsMono.txt' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_7_fonts_inter_latin_woff2 from '../admin/dist/fonts/inter-latin.woff2' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_8_fonts_jetbrains_mono_latin_woff2 from '../admin/dist/fonts/jetbrains-mono-latin.woff2' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_9_index_html from '../admin/dist/index.html' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_10_pay_html from '../admin/dist/pay.html' with { type: 'file' };

export interface AdminAsset {
  path: string;
  mime: string;
}

export const ADMIN_ASSETS: Record<string, AdminAsset> = {
  "/admin/assets/index-BeQOnwwi.js": { path: A_0_assets_index_BeQOnwwi_js as unknown as string, mime: "application/javascript; charset=utf-8" },
  "/admin/assets/index-CHMeYprt.css": { path: A_1_assets_index_CHMeYprt_css as unknown as string, mime: "text/css; charset=utf-8" },
  "/admin/assets/index-RIJR5MJD.js": { path: A_2_assets_index_RIJR5MJD_js as unknown as string, mime: "application/javascript; charset=utf-8" },
  "/admin/assets/pay-CSajqvgI.css": { path: A_3_assets_pay_CSajqvgI_css as unknown as string, mime: "text/css; charset=utf-8" },
  "/admin/assets/pay-Ck0kBzYp.js": { path: A_4_assets_pay_Ck0kBzYp_js as unknown as string, mime: "application/javascript; charset=utf-8" },
  "/admin/fonts/OFL-Inter.txt": { path: A_5_fonts_OFL_Inter_txt as unknown as string, mime: "text/plain; charset=utf-8" },
  "/admin/fonts/OFL-JetBrainsMono.txt": { path: A_6_fonts_OFL_JetBrainsMono_txt as unknown as string, mime: "text/plain; charset=utf-8" },
  "/admin/fonts/inter-latin.woff2": { path: A_7_fonts_inter_latin_woff2 as unknown as string, mime: "font/woff2" },
  "/admin/fonts/jetbrains-mono-latin.woff2": { path: A_8_fonts_jetbrains_mono_latin_woff2 as unknown as string, mime: "font/woff2" },
  "/admin/index.html": { path: A_9_index_html as unknown as string, mime: "text/html; charset=utf-8" },
  "/admin/pay.html": { path: A_10_pay_html as unknown as string, mime: "text/html; charset=utf-8" },
};

/** Index entry point for SPA fallback. */
export const ADMIN_INDEX_HTML: AdminAsset = ADMIN_ASSETS['/admin/index.html'];

export const ADMIN_ASSET_COUNT = 11;
