import { ChartTypeV2 } from '@preload/chart-types'

export interface PatternData {
  // Base meter, 4/8. notes eg.
  base: number
  notes: ChartTypeV2.note[]
  name: string
}

const patterns: PatternData[] = [
  {
    name: '工',
    base: 8,
    notes: [
      { time: 0, width: 1, snm: 0, lane: 0 },
      { time: 0, width: 1, snm: 0, lane: 1 },
      { time: 0, width: 1, snm: 0, lane: 2 },
      { time: 1, width: 1, snm: 0, lane: 1 },
      { time: 2, width: 1, snm: 0, lane: 0 },
      { time: 2, width: 1, snm: 0, lane: 1 },
      { time: 2, width: 1, snm: 0, lane: 2 }
    ]
  },
  {
    name: '3',
    base: 8,
    notes: [
      { time: 0, width: 1, snm: 0, lane: 0 },
      { time: 0, width: 1, snm: 0, lane: 1 },
      { time: 0, width: 1, snm: 0, lane: 2 },

      { time: 1, width: 1, snm: 0, lane: 2 },

      { time: 2, width: 1, snm: 0, lane: 0 },
      { time: 2, width: 1, snm: 0, lane: 1 },
      { time: 2, width: 1, snm: 0, lane: 2 },

      { time: 3, width: 1, snm: 0, lane: 2 },

      { time: 4, width: 1, snm: 0, lane: 0 },
      { time: 4, width: 1, snm: 0, lane: 1 },
      { time: 4, width: 1, snm: 0, lane: 2 }
    ]
  },
  {
    name: '2',
    base: 8,
    notes: [
      { time: 0, width: 1, snm: 0, lane: 0 },
      { time: 0, width: 1, snm: 0, lane: 1 },
      { time: 0, width: 1, snm: 0, lane: 2 },

      { time: 1, width: 1, snm: 0, lane: 0 },

      { time: 2, width: 1, snm: 0, lane: 0 },
      { time: 2, width: 1, snm: 0, lane: 1 },
      { time: 2, width: 1, snm: 0, lane: 2 },

      { time: 3, width: 1, snm: 0, lane: 2 },

      { time: 4, width: 1, snm: 0, lane: 0 },
      { time: 4, width: 1, snm: 0, lane: 1 },
      { time: 4, width: 1, snm: 0, lane: 2 }
    ]
  },
  {
    name: '5',
    base: 8,
    notes: [
      { time: 0, width: 1, snm: 0, lane: 0 },
      { time: 0, width: 1, snm: 0, lane: 1 },
      { time: 0, width: 1, snm: 0, lane: 2 },

      { time: 1, width: 1, snm: 0, lane: 2 },

      { time: 2, width: 1, snm: 0, lane: 0 },
      { time: 2, width: 1, snm: 0, lane: 1 },
      { time: 2, width: 1, snm: 0, lane: 2 },

      { time: 3, width: 1, snm: 0, lane: 0 },

      { time: 4, width: 1, snm: 0, lane: 0 },
      { time: 4, width: 1, snm: 0, lane: 1 },
      { time: 4, width: 1, snm: 0, lane: 2 }
    ]
  }
]

export const PatternGenerator = {
  patterns: patterns,
  generate(name: string, base4: number): ChartTypeV2.note[] {
    const p = patterns.find(p => p.name == name)
    if (!p) throw new Error("No pattern data found: " + name)

    const base = base4 * (4 / p.base)
    return p.notes.map((note) => {
      return {
        ...note,
        time: note.time * base,
      }
    })
  }
}
