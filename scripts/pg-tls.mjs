// The connection string for a check that runs from GitHub against the production database.
//
// Supabase signs the database's certificate itself, so checking it against the public list fails with
// "self-signed certificate in certificate chain". A script can ask `pg` for encryption without that check
// (`ssl: { rejectUnauthorized: false }`), but an `sslmode=require` inside the URL wins over that option,
// and `pg` reads it as "check the certificate". So the mode in the URL is set here. The connection stays
// encrypted, and the certificate is not checked: the same as `pg_dump` with `sslmode=require` in backup.yml.
export function encryptedUnchecked(url) {
  return url.replace(/([?&]sslmode=)[^&#]*/, '$1no-verify')
}
