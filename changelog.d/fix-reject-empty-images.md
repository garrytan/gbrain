**An empty image no longer replaces a saved image or reaches an embedding provider.**

### Fixed
- Image imports report a zero-byte file as an error, even with `--no-embed`. Other images in the batch can still import. Restore the original file before retrying.

<!-- behavior-change: reject_empty_image_imports -->
