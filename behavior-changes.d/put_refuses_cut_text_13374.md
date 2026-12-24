---
kind: breaking
exception: data-loss
---
gbrain put and gbrain capture now refuse UTF-8 text that stops in the middle of a character, because that means its sender died before it finished. It used to be saved as a complete page with a replacement character at the end. The command exits 2 with input_mismatch, saves nothing, and accepts the whole text under the same request ID. Text in another encoding, such as Latin-1, is saved as before. This catches only some cut pages: if a script pipes pages into put, capture, append or report, pass --expect-bytes or --expect-sha256 so a page that arrives cut is never saved. Without one of those flags gbrain cannot tell a sender that died from one that finished.
