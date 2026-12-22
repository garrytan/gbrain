---
kind: action
---
Document conversion (gbrain capture --file, gbrain import, inbox drops) now keeps values and text it used to change or drop without saying so. Excel dates, times, durations and percentages were stored as raw numbers (17 March 2026 as 46098); .csv files with semicolons between fields were split on their decimal commas; PowerPoint SmartArt text was left out; and headings in Word documents written in a non-English Word became plain lines. Notes you already imported from such files keep the old text until you import the original file again: run gbrain import <file>, or gbrain import <dir> --convert-documents for a folder. An unchanged note is skipped, and the original files are never modified.
