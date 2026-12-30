**In a copy of your brain on the Rust engine, very long numbers in a page's fields keep every digit, and those pages have files.**

### Fixed
- `gbrain engine copy` and `gbrain engine move` made no file for a page with a number that JavaScript can't hold exactly in its fields, like the ID of a post. Such a page could be read in the copy, but not changed. Now the number is text with all its digits in the page, its older versions and its file, and `gbrain engine back` brings back the same digits.
- A copy that you already have shows such a number with all its digits, up to about 19 of them. To give those pages files, make the copy again.
