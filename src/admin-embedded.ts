// AUTO-GENERATED — do not edit by hand.
// Run `bun run scripts/build-admin-embedded.ts` to regenerate.
// Source: admin/dist/.
//
// Bun resolves the file: imports to a path that works at runtime even
// inside a compiled binary (`bun build --compile`). The manifest maps
// the request path the express handler sees to (resolved-path, mime).

// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_0_assets_index_BRzx3EBf_css from '../admin/dist/assets/index-BRzx3EBf.css' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_1_assets_index_BfQHTta__js from '../admin/dist/assets/index-BfQHTta-.js' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_2_assets_index_gGI_Cq60_js from '../admin/dist/assets/index-gGI_Cq60.js' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_3_assets_pay_B7CYkuqN_js from '../admin/dist/assets/pay-B7CYkuqN.js' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_4_assets_pay_CSajqvgI_css from '../admin/dist/assets/pay-CSajqvgI.css' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_5_index_html from '../admin/dist/index.html' with { type: 'file' };
// @ts-ignore — type: 'file' is Bun ESM, not in lib.d.ts
import A_6_pay_html from '../admin/dist/pay.html' with { type: 'file' };

export interface AdminAsset {
  path: string;
  mime: string;
}

export const ADMIN_ASSETS: Record<string, AdminAsset> = {
  "/admin/assets/index-BRzx3EBf.css": { path: A_0_assets_index_BRzx3EBf_css as unknown as string, mime: "text/css; charset=utf-8" },
  "/admin/assets/index-BfQHTta-.js": { path: A_1_assets_index_BfQHTta__js as unknown as string, mime: "application/javascript; charset=utf-8" },
  "/admin/assets/index-gGI_Cq60.js": { path: A_2_assets_index_gGI_Cq60_js as unknown as string, mime: "application/javascript; charset=utf-8" },
  "/admin/assets/pay-B7CYkuqN.js": { path: A_3_assets_pay_B7CYkuqN_js as unknown as string, mime: "application/javascript; charset=utf-8" },
  "/admin/assets/pay-CSajqvgI.css": { path: A_4_assets_pay_CSajqvgI_css as unknown as string, mime: "text/css; charset=utf-8" },
  "/admin/index.html": { path: A_5_index_html as unknown as string, mime: "text/html; charset=utf-8" },
  "/admin/pay.html": { path: A_6_pay_html as unknown as string, mime: "text/html; charset=utf-8" },
};

/** Index entry point for SPA fallback. */
export const ADMIN_INDEX_HTML: AdminAsset = ADMIN_ASSETS['/admin/index.html'];

export const ADMIN_ASSET_COUNT = 7;
