// Template for HTTPS. Copy to RootCA.h (gitignored) and paste the PEM root
// certificate(s) that issued the production backend's TLS certificate.
//
// Without RootCA.h the firmware refuses https:// URLs ("tls_ca_missing")
// instead of connecting without certificate verification. http:// URLs (local
// reference backend on a trusted LAN) do not need it.
//
// How to find the right root: open the production API URL in a browser, view
// the certificate chain, and export the top (root) certificate as PEM. Hosting
// providers can change certificate authorities, so include every root they
// document as possible: concatenate several PEM blocks in the one string.
// Check the provider's documentation again before each season.

#pragma once

static const char ROOT_CA_PEM[] =
    "-----BEGIN CERTIFICATE-----\n"
    "...paste the root certificate here, one line per string...\n"
    "-----END CERTIFICATE-----\n";
