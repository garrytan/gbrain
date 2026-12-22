---
kind: fix
---
Importing a document again (gbrain import <file>, or gbrain import <dir> --convert-documents) no longer replaces a note that was edited since the last import. If the document has not changed, the note is left alone. If the document has changed too, the note is kept and the run reports that document as an error and says how to go on: ask the user whether to import the new version into a second note with gbrain import <file> --slug <new slug>, or to delete the edited note with the command the error gives and import again. Notes nobody edited are updated as before. Text an earlier import replaced may still be in gbrain history <slug>.
