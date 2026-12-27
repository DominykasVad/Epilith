// `git rebase --exec` sets GIT_DIR for the checks it runs. A test that starts
// git with that environment would work on the developer's clone instead of its
// own temporary repo.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("GIT_")) {
    delete process.env[name];
  }
}
