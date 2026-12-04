export function errorMessage(error) {
  return String(error?.message ?? error).replace(/^Error invoking remote method 'alyp': (?:\w*Error: )?/, "");
}
