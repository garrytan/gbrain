---
kind: default
---
gbrain policy init --preset now adds the preset's rules under the rules you already have instead of replacing them; when a preset rule and one of yours share an id, the stricter one wins. A preset change that only makes your policy stricter now applies from an agent session with no code to type (gbrain policy status records it as tightened without a code); a change that would allow anything more still waits for you to accept it.
