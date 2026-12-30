import type { PostSummary } from "../types";

const explicit = /(?:^|[^a-z0-9])a[. _-]*s[. _-]*m[. _-]*r(?![a-z0-9])/i;
const triggers = /\b(?:binaural|3dio|ku100|ear[ -]to[ -]ear|whisper(?:s|ing)?|tapping|ear cleaning|mouth sounds?|scratching|sleep aid|guided relaxation|audio roleplay)\b|耳かき|囁き|バイノーラル|音声作品|助眠|耳语|掏耳|속삭임|수면 유도/i;

export function creatorNameLooksAsmr(name: string) {
  return /a[. _-]*s[. _-]*m[. _-]*r/i.test(name.normalize("NFKC"));
}

export function assessAsmr(name: string, description: string | null | undefined, posts: PostSummary[]) {
  const sample = posts.slice(0, 40);
  const signals: string[] = [];
  let score = 0;
  function add(points: number, reason: string) {
    score += points;
    signals.push(reason);
  }

  const named = creatorNameLooksAsmr(name);
  if (named) add(100, "ASMR in creator name");
  const bio = (description ?? "").replace(/<[^>]*>/g, " ").normalize("NFKC");
  if (explicit.test(bio)) add(35, "ASMR in profile");
  let mentions = 0;
  let related = 0;
  const examples = new Set<string>();
  let audio = 0;
  let pictures = 0;
  for (const post of sample) {
    const text = (post.title + " " + post.excerpt).normalize("NFKC");
    if (explicit.test(text)) mentions++;
    const trigger = text.match(triggers);
    if (trigger) {
      related++;
      if (examples.size < 3) examples.add(trigger[0].toLowerCase());
    }
    if (post.mediaKinds.includes("audio")) audio++;
    if (!post.mediaPending && post.mediaKinds.length === 1 && post.mediaKinds[0] === "image") pictures++;
  }
  const count = sample.length;
  if (mentions >= 2 && mentions >= count * 0.3) {
    add(40, `ASMR in ${mentions} of ${count} posts`);
  } else if (mentions) {
    add(5, `ASMR in ${mentions} of ${count} posts`);
  }
  if (mentions >= 3 && mentions >= count * 0.6) add(20, "Most posts mention ASMR");
  if (audio * 10 > count * 3) add(100, `Audio in ${audio} of ${count} posts`);
  if (related >= 2) {
    const frequent = related >= 3 && related >= count / 2;
    add(frequent ? 35 : 20, `${related} posts mention ${[...examples].join(", ")}`);
  }
  if (!named && count >= 5 && pictures >= count * 0.8) add(-30, "Mostly image posts");
  return { detected: score >= 60, score: Math.max(0, Math.min(100, score)), signals };
}
