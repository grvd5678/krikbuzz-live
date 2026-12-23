import { PredictionBucket } from '../types';

export function getBucketForRuns(runs: number): PredictionBucket {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

export function scoreBucket(
  predicted: PredictionBucket,
  actual: PredictionBucket
): number {
  if (predicted === actual) return 10;
  if (
    (predicted === '0-5' && actual === '6-10') ||
    (predicted === '6-10' && (actual === '0-5' || actual === '11+')) ||
    (predicted === '11+' && actual === '6-10')
  ) {
    return 3;
  }
  return 0;
}
