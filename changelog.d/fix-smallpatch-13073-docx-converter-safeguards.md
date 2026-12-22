**Preserve active DOCX text inside tracked moves, text boxes, nested tables, simple fields, and RTL runs while excluding deleted text and enforcing traversal depth and conversion budget bounds.**

### Fixed
- Extract inline and block-level `w:moveTo` destinations, DrawingML and VML `w:txbxContent` text boxes, nested table cells, `w:fldSimple` visible results, and `w:dir` / `w:bdo` / `w:rtl` runs in `DocxConverter`, resolving `mc:AlternateContent` deterministically to a single branch without duplicating `mc:Choice` and `mc:Fallback` or resurrecting `w:del` / `w:moveFrom` / `w:delText` content, while capping traversal recursion at depth 16 and checking `currentConversionBudget()` throughout recursive walks (#13073).
