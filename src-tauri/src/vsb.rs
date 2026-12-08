//! Reads the note section of a vivid/stasis VSB v1 chart.

use serde::Serialize;

const HEADER: &[u8] = b"VSC\x01\x00";
type ParseResult<T> = Result<T, &'static str>;
pub type ChartData = (Vec<Note>, Vec<Timing>);

#[derive(Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Note {
    Tap {
        time: f64,
        lane: u8,
        width: u8,
        snm: u8,
    },
    Hold {
        time: f64,
        lane: u8,
        width: u8,
        len: f64,
    },
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Timing {
    time: f64,
    bpm: f64,
    num: u8,
    den: u8,
}

pub fn parse(bytes: &[u8]) -> ParseResult<ChartData> {
    let body = bytes
        .strip_prefix(HEADER)
        .ok_or("无效或不支持的 VSB 文件头")?;
    let mut reader = Reader(body);
    if reader.byte()? != 0xc0 {
        return Err("VSB 缺少音符区段");
    }

    let mut notes = Vec::new();
    let mut timing = Vec::new();
    loop {
        match reader.byte()? {
            0xa0 => reader.read_note(&mut notes, &mut timing)?,
            0xc1 => break,
            _ => return Err("VSB 音符区段中有无效标记"),
        }
    }

    match reader.byte()? {
        0xff => {}
        // Gimmicks come after the notes. Look for the section and file end markers
        // together so bytes in the gimmick data cannot be read as notes.
        0xe0 if reader.0.windows(2).any(|pair| pair == [0xe1, 0xff]) => {}
        _ => return Err("VSB 缺少结束标记"),
    }
    // A signed chart can have a binary trailer after the file end marker.
    Ok((notes, timing))
}

struct Reader<'a>(&'a [u8]);

impl Reader<'_> {
    fn read<const N: usize>(&mut self) -> ParseResult<[u8; N]> {
        let (bytes, rest) = self.0.split_first_chunk().ok_or("VSB 文件提前结束")?;
        self.0 = rest;
        Ok(*bytes)
    }

    fn byte(&mut self) -> ParseResult<u8> {
        Ok(self.read::<1>()?[0])
    }

    fn float(&mut self) -> ParseResult<f64> {
        Ok(f64::from(f32::from_le_bytes(self.read()?)))
    }

    fn read_note(&mut self, notes: &mut Vec<Note>, timing: &mut Vec<Timing>) -> ParseResult<()> {
        let (mut kind, mut lane, mut time, mut extra) = (0, 0, 0.0, None);
        loop {
            match self.byte()? {
                0xa1 => break,
                0xa2 => kind = self.byte()?,
                0xa3 => lane = self.byte()?,
                0xa4 => time = self.float()?,
                0xa6 => extra = self.read_extras()?,
                _ => return Err("VSB 音符中有无效字段"),
            }
        }

        if !time.is_finite() || extra.is_some_and(|value| !value.is_finite()) {
            return Err("VSB 音符中有无效数值");
        }

        match (kind, extra) {
            (2, Some(end)) => notes.push(Note::Hold {
                time,
                lane,
                width: 1,
                len: end - time,
            }),
            (3, Some(bpm)) => timing.push(Timing {
                time,
                bpm,
                num: 4,
                den: 4,
            }),
            (0 | 2 | 6, _) => notes.push(Note::Tap {
                time,
                lane,
                width: 1,
                snm: u8::from(kind == 6),
            }),
            (1 | 7 | 8, _) => notes.push(Note::Tap {
                time,
                lane,
                width: 2,
                snm: match kind {
                    7 => 1,
                    8 => 2,
                    _ => 0,
                },
            }),
            // Empty BPM events and gimmick records have no playable note.
            _ => {}
        }
        Ok(())
    }

    fn read_extras(&mut self) -> ParseResult<Option<f64>> {
        let mut primary = None;
        loop {
            let tag = self.byte()?;
            if tag == 0xa7 {
                return Ok(primary);
            }
            let id = self.byte()?;
            let value = match tag {
                3 | 6 | 0xb0 => f64::from(self.byte()?),
                7 | 0xb1 => f64::from(u16::from_le_bytes(self.read()?)),
                0xb2 | 0xb3 => f64::from(i32::from_le_bytes(self.read()?)),
                0xb5 => half_float(u16::from_le_bytes(self.read()?)),
                0xb7 => f64::from(u8::from(self.byte()? == 1)),
                0xb8 => {
                    let end = self
                        .0
                        .iter()
                        .position(|&byte| byte == 0)
                        .ok_or("VSB 字符串提前结束")?;
                    self.0 = &self.0[end + 1..];
                    if id == 1 {
                        primary = None;
                    }
                    continue;
                }
                _ => self.float()?,
            };
            // Holds and BPM changes use extra field 1 for their end time or BPM.
            if id == 1 {
                primary = Some(value);
            }
        }
    }
}

fn half_float(bits: u16) -> f64 {
    let sign = if bits & 0x8000 == 0 { 1.0 } else { -1.0 };
    let exponent = i32::from((bits >> 10) & 0x1f);
    let fraction = f64::from(bits & 0x03ff) / 1024.0;
    match exponent {
        0 => sign * fraction * 2.0_f64.powi(-14),
        31 if fraction == 0.0 => sign * f64::INFINITY,
        31 => f64::NAN,
        _ => sign * (1.0 + fraction) * 2.0_f64.powi(exponent - 15),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, to_value};

    fn record(chart: &mut Vec<u8>, kind: u8, lane: u8, time: f32, extra: &[u8]) {
        chart.extend([0xa0, 0xa2, kind, 0xa3, lane, 0xa4]);
        chart.extend(time.to_le_bytes());
        if !extra.is_empty() {
            chart.push(0xa6);
            chart.extend(extra);
            chart.push(0xa7);
        }
        chart.push(0xa1);
    }

    #[test]
    fn converts_note_types_and_timing_to_ipc_shape() {
        let mut chart = b"VSC\x01\x00\xc0".to_vec();
        record(&mut chart, 0, 0, -5.25, &[]);
        record(&mut chart, 1, 2, 5.5, &[]);
        record(&mut chart, 2, 3, 10.5, &[0xb3, 1, 40, 0, 0, 0]);
        record(&mut chart, 3, 0, 0.0, &[0xb6, 1, 0, 0, 0x34, 0x43]);
        record(&mut chart, 3, 0, 12.0, &[]);
        record(&mut chart, 4, 0, 13.0, &[]);
        record(&mut chart, 5, 0, 14.0, &[]);
        record(&mut chart, 6, 1, 25.0, &[]);
        record(&mut chart, 7, 2, 30.0, &[]);
        record(&mut chart, 8, 0, 35.0, &[]);
        chart.extend([0xc1, 0xff]);

        assert_eq!(
            to_value(parse(&chart).unwrap()).unwrap(),
            json!([
                [
                    {"time": -5.25, "lane": 0, "width": 1, "snm": 0},
                    {"time": 5.5, "lane": 2, "width": 2, "snm": 0},
                    {"time": 10.5, "lane": 3, "width": 1, "len": 29.5},
                    {"time": 25.0, "lane": 1, "width": 1, "snm": 1},
                    {"time": 30.0, "lane": 2, "width": 2, "snm": 1},
                    {"time": 35.0, "lane": 0, "width": 2, "snm": 2}
                ],
                [{"time": 0.0, "bpm": 180.0, "num": 4, "den": 4}]
            ])
        );
    }

    #[test]
    fn reads_multibyte_extra_and_ignores_gimmicks_and_signature() {
        let mut chart = b"VSC\x01\x00\xc0".to_vec();
        let mut extra = vec![0xb8, 2];
        extra.extend("测试".as_bytes());
        extra.extend([0, 0xb5, 1, 0x80, 0x58]); // f16 144 BPM
        record(&mut chart, 3, 0, 0.0, &extra);
        chart.extend([0xc1, 0xe0, 0xff, 0xc0, 0xa0, 0xe1, 0xff, 0xc0, 0xa0]);

        let (notes, timing) = parse(&chart).unwrap();
        assert!(notes.is_empty());
        assert_eq!(timing[0].bpm, 144.0);
    }

    #[test]
    fn rejects_invalid_headers_truncation_and_nonfinite_values() {
        let mut chart = b"VSC\x01\x00\xc0".to_vec();
        record(&mut chart, 2, 0, 20.5, &[0xb3, 1, 40, 0, 0, 0]);
        chart.extend([0xc1, 0xff]);
        for end in 0..chart.len() {
            assert!(parse(&chart[..end]).is_err(), "accepted {end} bytes");
        }
        chart[3] = 2;
        assert!(parse(&chart).is_err());

        let mut chart = b"VSC\x01\x00\xc0".to_vec();
        record(&mut chart, 0, 0, f32::NAN, &[]);
        chart.extend([0xc1, 0xff]);
        assert!(parse(&chart).is_err());
    }
}
