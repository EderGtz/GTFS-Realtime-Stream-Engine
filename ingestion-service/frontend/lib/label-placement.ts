/** Decides which vehicles may show their minutes when the map is crowded. */

export interface LabelCandidate {
    id: string;
    /** Position in screen pixels. */
    x: number;
    y: number;
    /** Higher goes first when two labels compete for the same space. */
    weight: number;
}

/** Worst first, skipping any label closer than the limit to one already placed. */
export function chooseLabels(candidates: LabelCandidate[], minDistancePx: number): Set<string> {
    const placed: LabelCandidate[] = [];
    for (const candidate of [...candidates].sort((a, b) => b.weight - a.weight)) {
        const isFree = placed.every((other) => {
            return Math.hypot(candidate.x - other.x, candidate.y - other.y) >= minDistancePx;
        });
        if (isFree) placed.push(candidate);
    }
    return new Set(placed.map((candidate) => candidate.id));
}
