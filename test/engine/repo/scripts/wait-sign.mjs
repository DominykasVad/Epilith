import { renameSync, writeFileSync } from "node:fs";

// Scripted gpg.program for tests: signals readiness via a PID file and waits
// for SIGUSR1 before emitting a valid GPG signature response.
function emitSignatureAndExit() {
  process.stderr.write(
    "[GNUPG:] BEGIN_SIGNING\n[GNUPG:] SIG_CREATED D 1 8 00 1700000000 FAKEFINGERPRINT\n",
  );
  process.stdout.write(
    "-----BEGIN PGP SIGNATURE-----\n\nZmFrZQ==\n-----END PGP SIGNATURE-----\n",
  );
  process.exit(0);
}

const readyFile = process.env.EPILITH_SIGN_READY_FILE;
if (!readyFile) {
  emitSignatureAndExit();
}

const keepAlive = setInterval(() => {}, 60_000);
process.once("SIGUSR1", () => {
  clearInterval(keepAlive);
  emitSignatureAndExit();
});
process.once("SIGUSR2", () => {
  clearInterval(keepAlive);
  process.stderr.write("gpg: signing failed: approval rejected\n");
  process.exit(1);
});

const tmpFile = `${readyFile}.${process.pid}.tmp`;
writeFileSync(tmpFile, `${process.pid}\n`);
renameSync(tmpFile, readyFile);
