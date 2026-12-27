---
kind: fix
---
On a brain that holds pictures, a search whose wording mentions a photo, image, picture or screenshot now also searches your text pages. It used to look only at the pictures, so "photo from Ann Example, 2025-06-10" missed the page with that title, and returned nothing when `types` was set. The answer now holds text pages and pictures side by side, so a search for pictures returns fewer pictures at the same limit. To get only pictures, set `cross_modal` to `image`.
