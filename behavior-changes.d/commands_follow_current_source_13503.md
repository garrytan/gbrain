---
kind: action
---
On a brain with more than one source, gbrain correct, rules, claims, questions pin and household now work in the current source, as gbrain put does. Before, they always used the source default, also when gbrain sources current named another one. Rules and household records you saved from the command line before this update stay in default, where sessions in your other source never read the rules. Run gbrain rules list --source default to see them, and save the ones you want again with gbrain correct. To mark an older household record, add --source default. With GBRAIN_SOURCE=__all__, a save is now refused until you name one source with --source.
