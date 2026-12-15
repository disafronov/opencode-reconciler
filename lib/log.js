// Twelve-factor logging: normal work to stdout, errors to stderr. In a shell
// automation the container journal is pid 1's descriptors; a code automation
// has no fs access, so it falls back to this process's console.
function log(message) {
  const line = String(message) + "\n";
  try {
    require("node:fs").appendFileSync("/proc/1/fd/1", line);
  } catch (err) {
    console.log(String(message));
  }
}

function fail(message) {
  const line = String(message) + "\n";
  try {
    require("node:fs").appendFileSync("/proc/1/fd/2", line);
  } catch (err) {
    console.error(String(message));
  }
}
