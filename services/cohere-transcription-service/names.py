"""Name fix for Cohere Transcribe 2, which takes no hint words (AIM-3036). Model-agnostic part.

Per chunk: keep the plain beam-4 text; propose name swaps from (a) a second, boosted decode and (b) Dutch sound-alike
matching; Cohere's teacher-forced score on the chunk decides: a swap is kept if
    score(swapped) + BONUS >= score(original), one bonus per candidate (also when it fixes a repeat).
Bot entries are dropped from the hints, no proposals on empty chunks, flat bonus per name
(not per token), repeated mishearings fixed together, a starting vowel/h counts in the sound-alike skeleton; a swap that only replaces
function words, or inserts a name between words, needs a larger margin.
"""
import difflib, re, unicodedata

PARTICLES = {"van", "der", "den", "ter", "ten", "de", "het", "la", "le", "du"}
BOT = re.compile(r"note\s*taker|notetaker|\bbot\b|\.ai\b", re.I)
MAX_SPAN = 4      # words of the original a single name may replace
MAX_DIFF = 6      # longest differing stretch between the two decodes that still counts as a name proposal
FUZZY_MIN = 0.8   # sound-alike similarity needed to propose (post-meeting; live passes its own, see main.py)
STOP_PENALTY = 4  # a swap that only replaces function words or fillers ("ik vind" -> Pim) needs this much more
INSERT_PENALTY = 2  # so does a name put between two words, replacing nothing
STOPWORDS = set("""
de het een en maar dat die dit deze dan als ook nog wel niet geen te van op aan met voor naar bij uit om tot
door over onder na zo er hier daar waar wat wie hoe ik je jij u hij zij ze wij mij mijn jouw zijn haar ons
onze hun ben bent waren heb hebt heeft hebben kan kun kunnen wil wilt moet moeten gaat gaan ga doe doet doen
zal zou nu al even toch dus want ja nee nou oke ok eh ehm uhm hm hmm mhm ah oh hè jawel zeg zegt vind vindt
of in we me is was had okay uh um he the a an and or but that this to on at for with are be it i you she they
my so yes no yeah yep well like just right actually basically also then there here what which who how not do
does did have has will would can could should our your their them us its""".split())  # Dutch, then English (mixed and English calls)


def norm(w: str) -> str:
    w = unicodedata.normalize("NFKD", w.lower())
    return re.sub(r"[^a-z0-9]", "", "".join(c for c in w if not unicodedata.combining(c)))


def hint_terms(hot: str) -> tuple[list[str], dict[str, str]]:
    """Hint phrases without bot entries, and their name words (normalized -> as written, capitalised)."""
    phrases = [p.strip() for p in hot.split(",") if p.strip() and not BOT.search(p)]
    surf = {}
    for p in phrases:
        for w in p.split():
            n = norm(w)
            if len(n) >= 3 and n not in PARTICLES:
                surf.setdefault(n, w[:1].upper() + w[1:] if w.islower() else w)
    return phrases, surf


def skel(s: str) -> str:
    """Consonant skeleton with Dutch sound classes; a starting vowel or h is kept as V."""
    s = norm(s)
    for a, b in (("sch", "s"), ("ch", "g"), ("ck", "k"), ("ph", "f"), ("th", "t"), ("dt", "t"), ("ij", "")):
        s = s.replace(a, b)
    if not s:  # also "ij" alone
        return ""
    cls = {"m": "N", "n": "N", "b": "P", "p": "P", "d": "T", "t": "T", "g": "K", "k": "K", "c": "K", "q": "K",
           "f": "F", "v": "F", "w": "F", "s": "S", "z": "S", "x": "KS", "l": "L", "r": "R", "j": "J"}
    out = "V" if s[0] in "aeiouyh" else ""
    for ch in s:
        for k in cls.get(ch, ""):
            if not out or out[-1] != k:
                out += k
    return out


def _same(a: list[str], name: str) -> bool:
    return " ".join(a) == " ".join(norm(x) for x in name.split())


def fuzzy_proposals(words, phrases, surf, fuzzy_min: float = FUZZY_MIN):
    """(i, j, name): words[i:j] sounds like a hint name (single words and multi-word hint phrases)."""
    a = [norm(w) for w in words]; terms = set(surf); out = set()
    targets = {surf[t]: t for t in terms if t.isalpha()}
    for p in phrases:
        ws = p.split(); idx = [k for k, w in enumerate(ws) if norm(w) in terms]
        spans = [ws[idx[0]:idx[-1] + 1]] if len(idx) >= 2 else []  # the full name, particles included
        for k in idx:  # a surname with its particles: "van der Berg"
            start = k
            while start > 0 and norm(ws[start - 1]) in PARTICLES:
                start -= 1
            if start < k:
                spans.append(ws[start:k + 1])
        for span in spans:
            targets[" ".join(surf.get(norm(w), w) for w in span)] = "".join(norm(w) for w in span)
    tk = {nm: skel(t) for nm, t in targets.items() if len(skel(t).lstrip("V")) >= 2}  # shorter: too short to judge
    normed = {nm: " ".join(norm(x) for x in nm.split()) for nm in tk}
    for n in (1, 2, 3):
        for i in range(len(words) - n + 1):
            s = "".join(a[i:i + n])
            if not s or any(x in terms for x in a[i:i + n]):
                continue
            ks = skel(s)
            if len(ks.lstrip("V")) < 2:
                continue
            for nm, kt in tk.items():
                if " ".join(a[i:i + n]) == normed[nm]:
                    continue
                msk = difflib.SequenceMatcher(a=ks, b=kt, autojunk=False)
                mch = difflib.SequenceMatcher(a=s, b=targets[nm], autojunk=False)
                # difflib's upper bounds first: most spans can't reach fuzzy_min, and the full ratio is the slow part
                if max(msk.real_quick_ratio(), mch.real_quick_ratio()) < fuzzy_min or max(msk.quick_ratio(), mch.quick_ratio()) < fuzzy_min:
                    continue
                sk, ch = msk.ratio(), mch.ratio()
                if ks[0] != kt[0] and ch < 0.6:
                    continue
                if max(sk, ch) >= fuzzy_min:
                    out.add((i, i + n, nm))
    return out


def boost_proposals(words, boosted, surf):
    """(i, j, name): where the boosted decode differs and has hint words, put them over any sub-span of the stretch."""
    terms = set(surf); a = [norm(w) for w in words]; b = [norm(w) for w in boosted]; out = set()
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(a=a, b=b, autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        idx = [k for k in range(j1, j2) if b[k] in terms]
        if not idx or max(i2 - i1, j2 - j1) > MAX_DIFF:
            continue
        start = idx[0]
        while start > j1 and b[start - 1] in PARTICLES:
            start -= 1
        # first to last hint word, with particles and the words between them ("van der Berg")
        name = " ".join(surf.get(b[k]) or re.sub(r"[^\w'-]+$", "", boosted[k]) for k in range(start, idx[-1] + 1))
        for i in range(i1, i2 + 1):
            for j in range(i, min(i2, i + MAX_SPAN) + 1):
                if (j == i and i2 > i1) or _same(a[i:j], name):
                    continue
                out.add((i, j, name))
    return out


def candidates(text: str, boosted: str, hot: str, fuzzy_min: float = FUZZY_MIN) -> list[tuple[tuple[int, int, str], ...]]:
    """Candidate edit sets on `text`; each is a tuple of non-overlapping (i, j, name). Empty text gets none."""
    words = text.split()
    if not words:
        return []
    phrases, surf = hint_terms(hot)
    if not surf:
        return []
    single = fuzzy_proposals(words, phrases, surf, fuzzy_min) | boost_proposals(words, boosted.split(), surf)
    cands = [(e,) for e in sorted(single)]
    # the same misheard words turned into the same name 2+ times: also try fixing all of them at once
    groups = {}
    for i, j, nm in single:
        if j > i:
            groups.setdefault((" ".join(norm(w) for w in words[i:j]), nm), []).append((i, j, nm))
    for es in groups.values():
        es = sorted(es); keep = []
        for e in es:
            if not keep or e[0] >= keep[-1][1]:
                keep.append(e)
        if len(keep) >= 2:
            cands.append(tuple(keep))
    return cands


def apply(words: list[str], edits) -> str:
    """Replace each words[i:j] by its name, right to left, keeping the trailing punctuation of the last word replaced."""
    ws = list(words)
    for i, j, nm in sorted(edits, key=lambda e: -e[0]):
        tail = re.search(r"[^\w]*$", ws[j - 1]).group(0) if j > i else ""
        ws = ws[:i] + [nm + tail] + ws[j:]
    return " ".join(ws)


def penalty(words: list[str], c) -> float:
    """Extra margin a candidate needs: it only replaces function words or fillers, or it replaces nothing."""
    if all(j == i for i, j, _ in c):
        return INSERT_PENALTY
    if all(norm(w) in STOPWORDS for i, j, _ in c for w in words[i:j]):
        return STOP_PENALTY
    return 0.0


def choose(text: str, cands, orig_score: float, cand_scores, bonus: float) -> tuple[str, list]:
    """Keep candidates that pass the check, best margin first, without overlaps; return the new text and the log."""
    words = text.split()
    scored = sorted(((s + bonus - penalty(words, c) - orig_score, c) for s, c in zip(cand_scores, cands)), key=lambda x: -x[0])
    taken, acc, log = [], [], []
    for mg, c in scored:
        if mg < 0:
            break
        spans = [(i, max(j, i + 0.5)) for i, j, _ in c]
        if any(lo < h and l < hi for lo, hi in spans for l, h in taken):
            continue
        taken += spans; acc += list(c)
        log.append({"from": [" ".join(words[i:j]) for i, j, _ in c], "to": c[0][2], "margin": round(mg, 2)})
    return (apply(words, acc) if acc else text), log
