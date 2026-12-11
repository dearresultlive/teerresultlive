export interface CommonTargetsData {
  direct: string[];
  house: number[];
  ending: number[];
}

export function calculateDailyCommonNumbers(
  prevFR: string | number | null | undefined,
  prevSR: string | number | null | undefined,
  dateStr?: string,
  gameKey?: string
): CommonTargetsData;

export function resolvePreviousPair(
  gameKey: string,
  previousRecord: any,
  archiveList?: any[]
): { fr: string; sr: string };

export function applyDynamicCommonNumbers(
  games: Record<string, any>,
  previousRecord: any,
  archiveList?: any[],
  dateStr?: string
): void;
