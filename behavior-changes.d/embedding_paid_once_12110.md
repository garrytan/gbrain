---
kind: fix
---
gbrain embed, sync, import and the embedding jobs stop sending pages after the first answer whose vectors don't fit the brain's embedding column, from a model that hasn't given a fitting one yet, say why and leave the rest queued; within one process they ask again after five minutes, and gbrain embed reports reason wrong_width in its result. A vector with an invalid coordinate now fails its own chunk instead of the whole request. When a request fails partway through a page, the vectors already paid for are saved and a retry or the next run sends only the missing chunks.
