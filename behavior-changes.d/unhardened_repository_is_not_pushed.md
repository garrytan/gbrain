---
kind: fix
---
After gbrain sources unharden, or after you remove a source, the shared post-commit hook no longer pushes that repository, also when another brain with the same Git hooks folder is hardened again. It writes a line to the push log instead. gbrain sources harden takes the repository up again, and gbrain git commit-push typed by hand works as before. For a repository you unhardened before this update, run gbrain sources unharden once more.
