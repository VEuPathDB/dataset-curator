/** A ribosomal frameshift moves the reading frame by one or two bases: a gap or overlap of at most this. */
export const MAX_FRAMESHIFT = 2;

const contains = (outer, inner) => outer.seqId === inner.seqId && outer.start <= inner.start && inner.end <= outer.end;

/**
 * The runs of CDS segments to join, one per exon holding several, when every CDS segment sits in an exon and each
 * run steps by a frameshift only; null when the transcript has any other CDS-outside-exon shape.
 */
export function frameshiftRuns(exons, cds) {
  if (!exons.length || cds.some((c) => !exons.some((e) => contains(e, c)))) return null;
  const runs = [];
  for (const e of exons) {
    const inside = cds.filter((c) => contains(e, c)).sort((a, b) => a.start - b.start);
    if (inside.length < 2) continue;
    if (inside.some((c, i) => i > 0 && Math.abs(c.start - inside[i - 1].end - 1) > MAX_FRAMESHIFT)) return null;
    runs.push(inside);
  }
  return runs;
}
