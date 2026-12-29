---
kind: fix
---
When you delete single facts, takes or timeline lines by hand from a note an agent wrote in, the next sync still keeps the line in the brain, but it now says so, and nothing writes the line back into your file. gbrain trust review lists each such line with its text, and gbrain trust review --accept-all --from <source> --waiting <note> deletes all of one note after one confirmation. gbrain trust drop keeps a line. Deleting a note's whole Facts section is not covered: those facts stay saved and can be written back, as before.
