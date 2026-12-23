**On a brain without managed writes, `gbrain think --take` can still overwrite a take the dream cycle stored.**

### Known issues
- **Known issue (also in earlier versions):** On a brain without managed writes, a take that the dream cycle stored can be overwritten by the next one added with `gbrain think --take` on the same page. If the old take had a grade, the new take then shows that grade. This release does not fix it; #13168 will. Until then, use `gbrain think` without `--take` on pages where the dream cycle stores takes.
