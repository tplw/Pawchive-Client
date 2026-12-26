//! Bounded, volatile rewind buffer. Keys are registration identities, never
//! provider URLs. Only serve complete, gap-free hits from the same session.
use super::*;
use std::ops::Range;
use std::sync::Weak;

const PAGE: usize = 256 * 1024;
const PAGES: usize = if cfg!(mobile) { 32 } else { 128 };

struct Block {
    key: Weak<AtomicU8>,
    offset: u64,
    bytes: Arc<Vec<u8>>,
}

#[derive(Default, Clone)]
pub(super) struct Rewind(Arc<Mutex<VecDeque<Block>>>);

#[derive(Clone)]
pub(super) struct History {
    ring: Rewind,
    key: Weak<AtomicU8>,
}

impl Rewind {
    pub fn for_registration(&self, key: &Arc<AtomicU8>) -> History {
        History {
            ring: self.clone(),
            key: Arc::downgrade(key),
        }
    }
}

pub(super) type Slice = (Arc<Vec<u8>>, Range<usize>);
impl History {
    pub fn record(&self, mut offset: u64, mut bytes: &[u8]) {
        let mut ring = self.ring.0.lock().unwrap_or_else(|e| e.into_inner());
        while !bytes.is_empty() {
            let append = ring
                .back_mut()
                .filter(|block| {
                    block.key.ptr_eq(&self.key)
                        && block.offset + block.bytes.len() as u64 == offset
                        && block.bytes.len() < PAGE
                })
                .and_then(|block| Arc::get_mut(&mut block.bytes));
            if let Some(page) = append {
                let n = bytes.len().min(PAGE - page.len());
                page.extend_from_slice(&bytes[..n]);
                offset += n as u64;
                bytes = &bytes[n..];
            } else {
                if ring.len() >= PAGES {
                    ring.pop_front();
                }
                let n = bytes.len().min(PAGE);
                let mut page = Vec::with_capacity(PAGE);
                page.extend_from_slice(&bytes[..n]);
                ring.push_back(Block {
                    key: self.key.clone(),
                    offset,
                    bytes: Arc::new(page),
                });
                offset += n as u64;
                bytes = &bytes[n..];
            }
        }
    }

    pub fn lookup(&self, mut offset: u64, end: u64) -> Option<Vec<Slice>> {
        let ring = self.ring.0.lock().ok()?;
        let mut slices = vec![];
        while offset <= end {
            let block = ring.iter().rev().find(|b| {
                b.key.ptr_eq(&self.key)
                    && offset >= b.offset
                    && offset - b.offset < b.bytes.len() as u64
            })?;
            let from = (offset - block.offset) as usize;
            let n = (end - offset + 1).min((block.bytes.len() - from) as u64) as usize;
            slices.push((block.bytes.clone(), from..from + n));
            offset += n as u64;
        }
        Some(slices)
    }
}
