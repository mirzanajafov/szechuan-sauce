import type { Random } from './random.ts'

export type SolveTimes = { measured: false; medianMs: number; sigma: number } | { measured: true; device: string; samplesMs: readonly [number, ...number[]] }

export const phoneSolveTimes: SolveTimes = {
  measured: true,
  device: 'Chrome 158 (WebKit) on an iPhone 16 Pro with iOS 27.2.1, 100 solves at 14 bits scaled to 18 at 2.03 million hashes a second',
  samplesMs: [
    865.4, 1344.8, 1412.3, 887.8, 616.6, 1118.7, 622.7, 1064.3, 632.3, 733.1, 974.2, 2397.8, 1092.3, 666.3, 1103.3, 1821.2, 2023.1, 805.2, 470, 1390.2, 1010,
    700.6, 889.6, 1475.5, 1594.8, 1104.3, 1077.9, 631.5, 1211.5, 887.6, 970.8, 442.3, 1006.4, 1045.2, 738.2, 1229.5, 981.8, 556.6, 964.4, 1124.6, 740.6, 1970.6,
    1170.7, 908.9, 1211.4, 563.1, 311.3, 1098.6, 930.4, 1564.2, 1213.7, 884, 879.5, 1408.9, 1002.8, 867.8, 1233.2, 632.7, 573, 924.4, 723.6, 652.5, 658.6,
    1832.5, 870, 844.2, 1137.7, 572.9, 1487.5, 701.8, 551.8, 595.6, 1177.5, 1938.9, 1576.8, 1276.6, 1342.5, 1272, 1272.9, 481.4, 851.4, 994.7, 929, 1349.4,
    766.6, 1308, 271.4, 777.7, 751.9, 731.4, 1206.2, 1163.6, 1356.6, 1110.1, 1016, 953.2, 791.6, 1862.3, 1487.1, 1020.3,
  ],
}

export const scriptSolveTimes: SolveTimes = {
  measured: true,
  device: 'openssl 3.5.7 speed on one P-core of the 12th Gen Intel(R) Core(TM) i7-1270P, SHA extensions on',
  samplesMs: [
    207.2, 338.7, 358.4, 305.9, 127.8, 400.3, 217.1, 308.2, 187.6, 219.6, 358.9, 238, 293.1, 305, 328.3, 241.5, 293.1, 355.5, 335.3, 190.6, 306.6, 338.1, 113.4,
    377.3, 168.8, 352.5, 281.4, 139.3, 361.8, 322.5, 198.4, 293.6, 332.9, 496.2, 444.2, 237.3, 261.6, 277.2, 308.5, 324.9, 272.3, 312.5, 166.3, 310.6, 367.8,
    375.1, 266.1, 153.9, 333.5, 222, 335.1, 117.4, 340.8, 242.3, 246.5, 334.6, 409.5, 327.5, 181.9, 193.8, 310.6, 270.9, 502.4, 166.9, 295.7, 232.6, 283.3,
    145.7, 187.4, 224.7, 104.5, 309.6, 355.3, 529.1, 380.4, 290.4, 356.3, 319.7, 243.3, 266.3, 579.1, 496.3, 245.8, 394.8, 426.3, 141.9, 207, 247.5, 557.1,
    280.8, 296.4, 150.9, 344.5, 151.9, 310.3, 455.6, 345.8, 259.3, 188.7, 332.8,
  ],
}

export function drawSolveMs(times: SolveTimes, random: Random): number {
  if (!times.measured) return random.lognormal(times.medianMs, times.sigma)
  return times.samplesMs[Math.floor(random.next() * times.samplesMs.length)] ?? times.samplesMs[0]
}
