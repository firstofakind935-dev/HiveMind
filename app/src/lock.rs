//! Locks everything a group sends, with AES-256-GCM. The label says what a piece is and where it belongs,
//! so the server can't pass off one piece as another. Same format as version 0.4 and later.
use crate::util::*;
use ring::{aead, hkdf};
use serde::{Deserialize, Serialize};
use x25519_dalek::{PublicKey, StaticSecret};

const VERSION: u8 = 1;
const HEAD: usize = 1 + 4 + 16 + 12;
pub type Key = [u8; 32];

struct Len32;
impl hkdf::KeyType for Len32 { fn len(&self) -> usize { 32 } }
fn derive(key: &[u8], salt: &[u8], use_for: &str) -> Key {
    let mut out = [0; 32];
    hkdf::Salt::new(hkdf::HKDF_SHA256, salt).extract(key).expand(&[format!("hivemind:{use_for}").as_bytes()], Len32).unwrap().fill(&mut out).unwrap();
    out
}
fn cipher(key: &Key, head: &[u8]) -> (aead::LessSafeKey, aead::Nonce) {
    let k = aead::UnboundKey::new(&aead::AES_256_GCM, &derive(key, &head[5..21], "data")).unwrap();
    (aead::LessSafeKey::new(k), aead::Nonce::try_assume_unique_for_key(&head[21..HEAD]).unwrap())
}

pub fn to_key(bytes: &[u8]) -> R<Key> { bytes.try_into().map_err(|_| err("The key does not fit. Someone changed this on the way.")) }
/// What a new member shows the server. It can't be turned back into the key.
pub fn join_token(key: &Key, group: &str) -> String { b64(&derive(key, group.as_bytes(), "join")) }

pub fn seal(key: &Key, epoch: u32, label: &str, data: &[u8]) -> Vec<u8> {
    let head = [&[VERSION][..], &epoch.to_be_bytes(), &random::<28>()].concat();
    let (k, nonce) = cipher(key, &head);
    let mut body = Vec::with_capacity(data.len() + 16);
    body.extend_from_slice(data);
    k.seal_in_place_append_tag(nonce, aead::Aad::from([&head, label.as_bytes()].concat()), &mut body).unwrap();
    [head, body].concat()
}

pub fn epoch_of(sealed: &[u8]) -> R<u32> {
    if sealed.len() < HEAD + 16 || sealed[0] != VERSION { return fail("This was locked by another version of HiveMind.") }
    Ok(u32::from_be_bytes(sealed[1..5].try_into().unwrap()))
}

pub fn unseal(key: &Key, label: &str, sealed: &[u8]) -> R<Vec<u8>> {
    epoch_of(sealed)?;
    let (head, body) = sealed.split_at(HEAD);
    let (k, nonce) = cipher(key, head);
    let mut body = body.to_vec();
    let n = k.open_in_place(nonce, aead::Aad::from([head, label.as_bytes()].concat()), &mut body).map_err(|_| err("The key does not fit. Someone changed this on the way."))?.len();
    body.truncate(n);
    Ok(body)
}

/// Each member also has a key pair, so the owner can hand a new group key to everyone except the person who was removed.
#[derive(Clone, Serialize, Deserialize)]
pub struct Pair { #[serde(rename = "pub")] pub public: String, #[serde(rename = "priv")] pub secret: String }
pub fn new_pair() -> Pair {
    let s = StaticSecret::from(random::<32>());
    Pair { public: b64(PublicKey::from(&s).as_bytes()), secret: b64(&s.to_bytes()) }
}
fn shared(secret: &str, public: &str) -> R<Key> {
    let s = StaticSecret::from(to_key(&un64(secret)?)?).diffie_hellman(&PublicKey::from(to_key(&un64(public)?)?));
    // A made-up public key can lead to a secret that everybody knows.
    if !s.was_contributory() { return fail("That key is not valid.") }
    Ok(s.to_bytes())
}

/// Only `to` can open it, and it proves that it comes from `from`.
pub fn hand_over(from: &Pair, to: &str, epoch: u32, label: &str, key: &Key) -> R<Vec<u8>> {
    let once = new_pair();
    let secret = [shared(&once.secret, to)?, shared(&from.secret, to)?].concat();
    let public = un64(&once.public)?;
    Ok([&public[..], &seal(&derive(&secret, &public, "handover"), epoch, label, key)].concat())
}
pub fn take_over(me: &Pair, from: &str, label: &str, sealed: &[u8]) -> R<Key> {
    if sealed.len() < 32 { return fail("The new key is damaged.") }
    let (public, rest) = sealed.split_at(32);
    let secret = [shared(&me.secret, &b64(public))?, shared(&me.secret, from)?].concat();
    to_key(&unseal(&derive(&secret, public, "handover"), label, rest)?)
}
