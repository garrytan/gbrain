**A search for "photo from Ann Example, 2025-06-10" finds the page with that title on a brain that holds pictures.**

### Fixed
- On a brain with image embeddings, a question that mentions a photo, image, picture or screenshot searched only the pictures and skipped the word, title and text searches. Text pages were missing from the answer, and with `types` set it could be empty. All searches now run, and pictures and text pages take turns in the answer: a text page that holds every word of the question comes first, otherwise the best picture does. `cross_modal: image` still returns pictures only.

<!-- behavior-change: photo_words_find_text_pages -->
