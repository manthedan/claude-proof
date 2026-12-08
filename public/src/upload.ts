// Strict UTF-8 .md / .txt spec file reader (DOM-free for unit testing).
export async function readSpecFile(file: Pick<File, 'name' | 'size' | 'arrayBuffer'>, max: number) {
  if (!/\.(md|txt)$/i.test(file?.name ?? '')) throw new Error('Choose a .md or .txt file.');
  const limit = `Choose a file with at most ${max.toLocaleString('en-US')} characters.`;
  if (file.size > max * 4) throw new Error(limit);
  let text: string;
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
