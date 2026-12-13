# Third-party notices

Stelee is licensed under the Apache License 2.0 (see [LICENSE](LICENSE) and
[NOTICE](NOTICE)). It includes the third-party software and models listed
below, each under its own license. The license texts follow the table.

| Component | Version | Files in Stelee | License |
| --- | --- | --- | --- |
| [Web-Use](https://github.com/Jeomon/Web-Use) (adapted, not bundled) | 2025 | `lib/semanticTree.js`, `lib/agent/loopGuard.js`, page marking in `background.js` | MIT, Copyright (c) 2025 CursorTouch |
| [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) | 1.17.3 | `lib/onnxruntime-web/` | MIT, Copyright (c) Microsoft Corporation |
| [tesseract.js](https://github.com/naptha/tesseract.js) | 7.0.0 | `lib/tesseract.min.js`, `lib/worker.min.js` | Apache License 2.0 |
| [tesseract.js-core](https://github.com/naptha/tesseract.js-core) (Tesseract OCR compiled to WebAssembly) | bundled with tesseract.js 7 | `lib/tesseract-core-simd.wasm`, `lib/tesseract-core-simd.wasm.js` | Apache License 2.0 |
| [Ultra-Light-Fast-Generic-Face-Detector-1MB](https://github.com/Linzaer/Ultra-Light-Fast-Generic-Face-Detector-1MB) (RFB-320) | — | `models/version-RFB-320.onnx` | MIT, Copyright (c) 2019 linzai |
| [regenerator-runtime](https://github.com/facebook/regenerator) (inside tesseract.js) | — | `lib/tesseract.min.js`, `lib/worker.min.js` | MIT, Copyright (c) 2014-present, Facebook, Inc. |
| [buffer](https://github.com/feross/buffer) (inside tesseract.js worker) | — | `lib/worker.min.js` | MIT, Copyright (c) Feross Aboukhadijeh and contributors |
| [ieee754](https://github.com/feross/ieee754) (inside tesseract.js worker) | — | `lib/worker.min.js` | BSD-3-Clause, Copyright 2008 Fair Oaks Labs, Inc. |
| [zlib.js](https://github.com/imaya/zlib.js) (inside tesseract.js worker) | — | `lib/worker.min.js` | MIT, Copyright (c) 2012 imaya |
| Tesseract `eng` language data (optional, not bundled; see README) | 4.0.0 best_int | `lib/tessdata/eng.traineddata.gz` | Apache License 2.0 |

The Apache-2.0 components (tesseract.js, tesseract.js-core and the
language data) use the same license text as Stelee's [LICENSE](LICENSE)
file. Neither project ships a NOTICE file.

---

## MIT License: Web-Use

```
MIT License

Copyright (c) 2025 CursorTouch

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## MIT License: ONNX Runtime

```
MIT License

Copyright (c) Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## MIT License: Ultra-Light-Fast-Generic-Face-Detector-1MB

```
MIT License

Copyright (c) 2019 linzai

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## MIT License: regenerator-runtime, buffer, zlib.js

These are bundled inside the minified tesseract.js files. Each is under the
MIT License text above, with its copyright holder as listed in the table:
Facebook, Inc. (regenerator-runtime), Feross Aboukhadijeh and contributors
(buffer), and imaya (zlib.js).

## BSD 3-Clause License: ieee754

```
Copyright 2008 Fair Oaks Labs, Inc.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its contributors
   may be used to endorse or promote products derived from this software
   without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```
