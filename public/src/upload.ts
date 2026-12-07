// Reading a spec the user picked from disk. Kept free of the DOM so the rules
// (strict UTF-8, no binary, not blank, within the size limit) are unit-tested.

/**
 * The text of an uploaded .md / .txt file, or an Error that says what is wrong
 * with it. Nothing is repaired or guessed: a file that is not clean UTF-8 text
 * is refused rather than loaded with replacement characters in it.
 */
export async function readSpecFile(file: Pick<File, 'name' | 'size' | 'arrayBuffer'>, max: number) {
  if (!/\.(md|txt)$/i.test(file?.name ?? '')) throw new Error('Choose a .md or .txt file.');
  const limit = `Choose a file with at most ${max.toLocaleString('en-US')} characters.`;
  // UTF-8 spends at most four bytes on a character, so a larger file cannot fit.
  if (file.size > max * 4) throw new Error(limit);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    throw new Error(`${file.name} is not UTF-8 text. Save it as plain UTF-8 and try again.`);
  }
  if (text.includes('\0')) throw new Error(`${file.name} contains binary data, not plain text.`);
  if (!text.trim()) throw new Error(`${file.name} is empty.`);
  if (text.length > max) throw new Error(limit);
  return text;
}
