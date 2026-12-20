/*
 * Owner decisions for the third-party code the `attest` bin bundle inlines. The bundle script
 * fails when a bundled package is missing from these tables where it needs an entry, so each
 * entry is a reviewed decision rather than a default.
 */

type SuppliedLicenseText = {
  /** Where the text was taken from, so a reviewer can check it. */
  source: string;
  text: string;
};

/** SPDX identifiers that allow redistribution in a bundle with only attribution. */
const PERMISSIVE_LICENSES: ReadonlySet<string> = new Set([
  '0BSD',
  'Apache-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CC0-1.0',
  'ISC',
  'MIT',
  'MIT-0',
  'Unlicense',
]);

/**
 * Packages whose license the owner accepted although it is not in the permissive set, by name,
 * with the exact license expression accepted. A changed expression fails the build again.
 */
const ACCEPTED_LICENSES: ReadonlyMap<string, string> = new Map<string, string>([]);

/**
 * License texts for bundled packages that ship no license file, by `name@version`. Most
 * licenses, MIT included, require the copyright and permission text in every copy, so a
 * package version without a file needs an entry here. A new version needs a new entry.
 */
const SUPPLIED_LICENSE_TEXTS: ReadonlyMap<string, SuppliedLicenseText> = new Map([
  [
    // The npm package declares MIT and names Standard Webhooks as its author. Upstream added this
    // MIT file for the JavaScript library after 1.0.0; the repository root is Apache-2.0.
    'standardwebhooks@1.0.0',
    {
      source:
        'https://github.com/standard-webhooks/standard-webhooks/blob/0c5d5138/libraries/javascript/LICENSE',
      text: `The MIT License

Copyright (c) 2023 Standard Webhooks

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.`,
    },
  ],
]);

export { ACCEPTED_LICENSES, PERMISSIVE_LICENSES, SUPPLIED_LICENSE_TEXTS };
