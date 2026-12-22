---
kind: action
---
Document conversion (gbrain capture --file, gbrain import, inbox drops) now keeps values and text it used to change or drop without saying so. Excel dates, times, durations and percentages were stored as raw numbers (17 March 2026 as 46098); PowerPoint SmartArt text was left out; and headings in Word documents written in a non-English Word became plain lines. Notes you already imported from such files keep the old text until you import the original again the way you did the first time: gbrain import <file> with the same path (and the same --slug, if you used one), or gbrain import <dir> --convert-documents with the same folder. An unchanged note is skipped, and the original files are never modified.
