# Luckout

## Working rules

- Don't scaffold, install, or build while we're still discussing; wait for an explicit go.
- Change the Rust program in `programs/` only when the user explicitly allows it.
- Keys go in `.env` files (gitignored) that the user fills in.
- Make every change in your own git worktree off `origin/staging` (`git worktree add .claude/worktrees/<name> -b <branch> origin/staging`), never in the main checkout: other agents work there at the same time.
