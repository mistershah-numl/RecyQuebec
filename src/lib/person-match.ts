/**
 * Does the mailbox belong to this person? jprovencher@, jean.provencher@, provencher@,
 * jean@ match Jean Provencher; r.provencher@ and ju.provencher@ do not (other first name).
 */
export function localMatchesPerson(localPart: string, personName: string): boolean {
  const parts = personName
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z]+/)
    .filter(Boolean);
  if (!parts.length) return false;
  const first = parts.length >= 2 ? parts[0]! : "";
  const surnames = (parts.length >= 2 ? parts.slice(1) : parts).filter((t) => t.length >= 3);
  const flat = localPart.toLowerCase().replace(/[^a-z]/g, "");
  if (!flat) return false;
  for (const last of surnames) {
    const at = flat.indexOf(last);
    if (at < 0) continue;
    const rest = flat.slice(0, at) + flat.slice(at + last.length);
    if (!rest) return true; // provencher@
    if (!first) return rest.length <= 1;
    // rest must be the first name, its initial, or a shortening of it
    if (
      rest === first ||
      rest === first[0] ||
      (rest.length >= 2 && first.startsWith(rest) && rest.length >= 3)
    )
      return true;
    if (rest.length >= first.length && rest.startsWith(first)) return true; // jeanp@
    if (rest.length === 2 && rest[0] === first[0] && parts.length >= 3 && rest[1] === parts[1]![0])
      return true; // jm + last
    return false;
  }
  // first name alone (jean@) or first name + last initial (jeanp@)
  if (
    first.length >= 3 &&
    (flat === first || (flat.length === first.length + 1 && flat.startsWith(first)))
  )
    return true;
  return false;
}
