#!/bin/sh
# Generates a throwaway CA and a server certificate for "localhost".
# For local testing only. Skips work when the files already exist.
set -e
cd /certs
if [ -f server.crt ] && [ -f ca.crt ]; then exit 0; fi
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=cache-remember test CA" \
  -keyout ca.key -out ca.crt
openssl req -newkey rsa:2048 -nodes -subj "/CN=localhost" -keyout server.key -out server.csr
printf "subjectAltName=DNS:localhost,IP:127.0.0.1\n" > san.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 3650 \
  -extfile san.ext -out server.crt
chmod 644 server.key ca.key
rm -f server.csr san.ext
