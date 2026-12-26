---
kind: fix
---
context_pack and delta now read an entity list sent as JSON text, such as '["people/alice-example", "companies/acme-example"]', the same way as a real list. They used to split it at every comma, brackets and quotes included, and answer with the wrong cards or none, without an error. Text that starts like a JSON list but is not a list of strings is now refused with invalid_params. Comma-separated names work as before; a name that itself starts with a bracket and a quote, such as ["Q1"] Report, has to be sent in a real list.
