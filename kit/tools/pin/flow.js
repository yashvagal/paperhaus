/* Paperhaus: keep working on the same file, and remember recent files.
 *
 * When any tool saves a file, Paperhaus keeps a copy in this browser (IndexedDB) and offers
 * the next steps: compress it, add a password, sign it... The next
 * tool opens with the file already loaded, so there is no download and upload again.
 *
 * How it knows a tool saved a file: tools save by clicking a download link to a blob, so
 * this watches blob links being made and clicked. How the next tool gets the file: its
 * address carries ?ph-file=<id>, and the file is put into the page's file picker.
 * Sync (opt-in, per account): when it is on, each saved file is also encrypted here with the
 * account's key (AES-GCM) and uploaded to /api/files, so it shows up in Recent on every device
 * the person signs in to. On by default; turning it off removes the synced copies.
 * Runs on every app page; plain script, no build step.
 */
(function () {
  'use strict';

  var DB = 'paperhaus-flow';
  // Build version from this script's address, for /tools-index.json (the service worker keeps
  // .json cache-first, so each build fetches it at a new address).
  var BUILD_V =
    ((document.currentScript && document.currentScript.src) || '').split(
      '?v='
    )[1] || '';
  var MAX_FILES = 30;
  var MAX_BYTES = 200 * 1024 * 1024;

  // ---------------------------------------------------------------- storage

  function db() {
    return new Promise(function (resolve, reject) {
      var r = indexedDB.open(DB, 1);
      r.onupgradeneeded = function () {
        r.result.createObjectStore('files', { keyPath: 'id' });
      };
      r.onsuccess = function () {
        resolve(r.result);
      };
      r.onerror = function () {
        reject(r.error);
      };
    });
  }

  function tx(mode, fn) {
    return db().then(function (d) {
      return new Promise(function (resolve, reject) {
        var t = d.transaction('files', mode);
        var out = fn(t.objectStore('files'));
        t.oncomplete = function () {
          resolve(out && 'result' in out ? out.result : out);
        };
        t.onerror = function () {
          reject(t.error);
        };
      });
    });
  }

  function list() {
    return tx('readonly', function (s) {
      return s.getAll();
    }).then(function (all) {
      return (all || []).sort(function (a, b) {
        return b.at - a.at;
      });
    });
  }

  function get(id) {
    return tx('readonly', function (s) {
      return s.get(id);
    });
  }

  function put(blob, name, meta) {
    var rec = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      name: name || 'file',
      type: blob.type || guessType(name),
      size: blob.size,
      at: Date.now(),
      tool: (meta && meta.tool) || '',
      what: (meta && meta.what) || '',
      kept: !(meta && meta.temp),
      blob: blob,
    };
    return store(rec).then(function () {
      if (rec.kept && syncCached()) uploadSoon(rec);
      return rec;
    });
  }

  function store(rec) {
    return tx('readwrite', function (s) {
      s.put(rec);
    }).then(prune);
  }

  /** Keep the newest files, within a size budget. Hand-off copies go after an hour. */
  function prune() {
    return list().then(function (all) {
      var total = 0;
      var kept = 0;
      var drop = [];
      all.forEach(function (r) {
        var stale = !r.kept && Date.now() - r.at > 3600000 && !inCurrent(r.id);
        if (stale || kept >= MAX_FILES || total + r.size > MAX_BYTES)
          drop.push(r.id);
        else {
          total += r.size;
          if (r.kept) kept++;
        }
      });
      if (!drop.length) return;
      return tx('readwrite', function (s) {
        drop.forEach(function (id) {
          s.delete(id);
        });
      });
    });
  }

  /** Forget one file, here and in the account. */
  function removeFile(id) {
    var local = tx('readwrite', function (s) {
      s.delete(id);
    });
    var remote = syncCached()
      ? fetch('/api/files/' + encodeURIComponent(id), {
          method: 'DELETE',
          credentials: 'same-origin',
        }).catch(function () {})
      : null;
    statusP = null;
    return Promise.all([local, remote]);
  }

  /** Empties Recent here, and the synced copies too when sync is on. */
  function clear() {
    var local = tx('readwrite', function (s) {
      s.clear();
    });
    var remote = syncCached()
      ? fetch('/api/files', {
          method: 'DELETE',
          credentials: 'same-origin',
        }).catch(function () {})
      : null;
    return Promise.all([local, remote]);
  }

  // ---------------------------------------------------------------- sync across devices

  var SYNC_LIMIT = 24 * 1024 * 1024 - 64;
  var SYNC_FILES = 30;
  var enc = new TextEncoder();
  var dec = new TextDecoder();
  var keyP = null;
  var statusP = null;

  function syncCached() {
    try {
      return localStorage.getItem('ph-sync-on') !== '0';
    } catch (e) {
      return true;
    }
  }
  function remember(on) {
    try {
      localStorage.setItem('ph-sync-on', on ? '1' : '0');
    } catch (e) {
      /* fine */
    }
  }

  function api(path, init) {
    return fetch(
      '/api/files' + path,
      Object.assign({ credentials: 'same-origin' }, init || {})
    ).then(function (r) {
      if (!r.ok) throw new Error('sync ' + r.status);
      return r;
    });
  }

  /** { on, files } for the signed-in account; one request per page unless refreshed. */
  function syncStatus(refresh) {
    if (!statusP || refresh) {
      statusP = api('')
        .then(function (r) {
          return r.json();
        })
        .then(function (j) {
          remember(!!j.on);
          return { on: !!j.on, files: Array.isArray(j.files) ? j.files : [] };
        })
        .catch(function () {
          statusP = null;
          return { on: syncCached(), files: [], offline: true };
        });
    }
    return statusP;
  }

  function key() {
    if (!keyP) {
      keyP = api('/key')
        .then(function (r) {
          return r.json();
        })
        .then(function (j) {
          return crypto.subtle.importKey(
            'raw',
            unb64(j.key),
            'AES-GCM',
            false,
            ['encrypt', 'decrypt']
          );
        })
        .catch(function (e) {
          keyP = null;
          throw e;
        });
    }
    return keyP;
  }

  function seal(bytes) {
    return key().then(function (k) {
      var iv = crypto.getRandomValues(new Uint8Array(12));
      return crypto.subtle
        .encrypt({ name: 'AES-GCM', iv: iv }, k, bytes)
        .then(function (ct) {
          var out = new Uint8Array(12 + ct.byteLength);
          out.set(iv, 0);
          out.set(new Uint8Array(ct), 12);
          return out;
        });
    });
  }

  function unseal(buf) {
    var u = new Uint8Array(buf);
    return key().then(function (k) {
      return crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: u.subarray(0, 12) },
        k,
        u.subarray(12)
      );
    });
  }

  // One upload at a time, so two saves never race each other on the account's file list.
  var upQ = Promise.resolve();
  function upload(rec) {
    var run = function () {
      return uploadNow(rec);
    };
    var p = upQ.then(run, run);
    upQ = p.catch(function () {});
    return p;
  }
  /** Upload a just-saved file, trying again a few times if the network drops. */
  function uploadSoon(rec) {
    var waits = [4000, 20000, 90000];
    (function go(i) {
      upload(rec).catch(function () {
        if (i < waits.length)
          setTimeout(function () {
            go(i + 1);
          }, waits[i]);
      });
    })(0);
  }
  function uploadNow(rec) {
    if (!rec.blob || rec.size > SYNC_LIMIT) return Promise.resolve(false);
    var meta = JSON.stringify({
      name: rec.name,
      type: rec.type,
      tool: rec.tool,
      what: rec.what,
      size: rec.size,
    });
    return Promise.all([
      rec.blob.arrayBuffer().then(seal),
      seal(enc.encode(meta)),
    ]).then(function (both) {
      return api('/' + rec.id, {
        method: 'PUT',
        headers: {
          'x-ph-meta': b64(both[1]),
          'x-ph-at': String(rec.at),
          'content-type': 'application/octet-stream',
        },
        body: both[0],
      }).then(function () {
        statusP = null;
        return true;
      });
    });
  }

  // Small encrypted records that follow the account (the Sign page's "Sent for signing" list).
  function putRecord(kind, id, obj) {
    if (!syncCached()) return Promise.resolve(false);
    return seal(enc.encode(JSON.stringify(obj))).then(function (ct) {
      return api('/rec/' + kind + '/' + id, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          at: obj.createdAt || Date.now(),
          data: b64(ct),
        }),
      }).then(function () {
        return true;
      });
    });
  }
  function deleteRecord(kind, id) {
    if (!syncCached()) return Promise.resolve(false);
    return api('/rec/' + kind + '/' + id, { method: 'DELETE' }).then(
      function () {
        return true;
      }
    );
  }
  function listRecords(kind) {
    if (!syncCached()) return Promise.resolve([]);
    return api('/rec/' + kind)
      .then(function (r) {
        return r.json();
      })
      .then(function (j) {
        return Promise.all(
          (j.items || []).map(function (it) {
            if (it.gone) return { id: it.id, gone: true };
            return unseal(unb64(it.data))
              .then(function (plain) {
                return JSON.parse(dec.decode(plain));
              })
              .catch(function () {
                return null;
              });
          })
        );
      })
      .then(function (all) {
        return all.filter(Boolean);
      });
  }

  /** Signing requests sent from this browser (the Sign page keeps them in IndexedDB). */
  function localSent() {
    return new Promise(function (resolve) {
      var req;
      try {
        req = indexedDB.open('paperhaus-esign', 1);
      } catch (e) {
        return resolve([]);
      }
      req.onupgradeneeded = function () {
        req.result.createObjectStore('sent', { keyPath: 'id' });
      };
      req.onerror = function () {
        resolve([]);
      };
      req.onsuccess = function () {
        try {
          var g = req.result.transaction('sent').objectStore('sent').getAll();
          g.onsuccess = function () {
            resolve(g.result || []);
          };
          g.onerror = function () {
            resolve([]);
          };
        } catch (e) {
          resolve([]);
        }
      };
    });
  }

  /** Send signing requests made here that the account does not have yet. */
  function catchUpSent() {
    return Promise.all([
      localSent(),
      api('/rec/sent').then(function (r) {
        return r.json();
      }),
    ]).then(function (both) {
      var there = {};
      (both[1].items || []).forEach(function (it) {
        there[it.id] = 1;
      });
      var now = Date.now();
      var todo = both[0].filter(function (s) {
        return (
          s && s.id && !there[s.id] && (s.retainUntil || s.expires || 0) > now
        );
      });
      return todo.reduce(function (p, s) {
        return p.then(function () {
          return putRecord('sent', s.id, s).catch(function () {});
        });
      }, Promise.resolve());
    });
  }

  /** Send files saved here that did not finish uploading (say the page closed mid-upload). */
  function catchUp() {
    if (!syncCached()) return Promise.resolve();
    return syncStatus().then(function (st) {
      if (!st.on || st.offline) return;
      catchUpSent().catch(function () {});
      var there = {};
      var oldest = Infinity;
      st.files.forEach(function (f) {
        there[f.id] = 1;
        oldest = Math.min(oldest, f.at);
      });
      var room = SYNC_FILES - st.files.length;
      return list().then(function (all) {
        var todo = all.filter(function (r) {
          return (
            r.kept &&
            !there[r.id] &&
            r.size <= SYNC_LIMIT &&
            (room > 0 || r.at > oldest)
          );
        });
        todo = todo.slice(0, SYNC_FILES);
        if (!todo.length) return;
        return todo
          .reverse()
          .reduce(function (p, r) {
            return p.then(function () {
              return upload(r).catch(function () {});
            });
          }, Promise.resolve())
          .then(function () {
            return syncStatus(true);
          });
      });
    });
  }

  /** Synced files that are not in this browser yet, as Recent entries without a blob. */
  function remoteList() {
    return syncStatus().then(function (st) {
      if (!st.on || !st.files.length) return [];
      return Promise.all(
        st.files.map(function (f) {
          return unseal(unb64(f.meta))
            .then(function (m) {
              var j = JSON.parse(dec.decode(m));
              return {
                id: f.id,
                name: j.name || 'file',
                type: j.type || '',
                size: j.size || f.size,
                at: f.at,
                tool: j.tool || '',
                what: j.what || '',
                kept: true,
                remote: true,
              };
            })
            .catch(function () {
              return null;
            });
        })
      ).then(function (all) {
        return all.filter(Boolean);
      });
    });
  }

  /** Recent here plus synced files from other devices, newest first. */
  function listAll() {
    return Promise.all([
      list(),
      remoteList().catch(function () {
        return [];
      }),
    ]).then(function (both) {
      var have = {};
      both[0].forEach(function (r) {
        have[r.id] = 1;
      });
      return both[0]
        .concat(
          both[1].filter(function (r) {
            return !have[r.id];
          })
        )
        .sort(function (a, b) {
          return b.at - a.at;
        });
    });
  }

  /** A file from Recent here, or downloaded from sync (and then kept here too). */
  function getAny(id) {
    return get(id).then(function (rec) {
      if (rec || !syncCached()) return rec;
      return Promise.all([
        api('/' + id).then(function (r) {
          return r.arrayBuffer();
        }),
        remoteList(),
      ])
        .then(function (both) {
          var info = both[1].filter(function (r) {
            return r.id === id;
          })[0];
          if (!info) return null;
          return unseal(both[0]).then(function (plain) {
            var r = Object.assign({}, info, {
              blob: new Blob([plain], { type: info.type }),
            });
            delete r.remote;
            r.size = r.blob.size;
            return store(r).then(function () {
              return r;
            });
          });
        })
        .catch(function () {
          return null;
        });
    });
  }

  /** Turn sync on (and send what is already in Recent here) or off (and forget synced copies). */
  function setSync(on) {
    return api('/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ on: !!on }),
    }).then(function () {
      remember(on);
      statusP = null;
      if (!on) return syncStatus(true);
      return syncStatus(true).then(function (st) {
        var there = {};
        st.files.forEach(function (f) {
          there[f.id] = 1;
        });
        return list()
          .then(function (all) {
            var todo = all.filter(function (r) {
              return r.kept && !there[r.id];
            });
            // Oldest first, so the server keeps the newest when it trims.
            return todo.reverse().reduce(function (p, r) {
              return p.then(function () {
                return upload(r).catch(function () {});
              });
            }, Promise.resolve());
          })
          .then(function () {
            return syncStatus(true);
          });
      });
    });
  }

  function b64(u8) {
    var s = '';
    for (var i = 0; i < u8.length; i += 0x8000)
      s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function unb64(s) {
    var bin = atob(s);
    var u = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  }

  function guessType(name) {
    var ext = (String(name).match(/\.([a-z0-9]+)$/i) || [])[1] || '';
    ext = ext.toLowerCase();
    return (
      {
        pdf: 'application/pdf',
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        webp: 'image/webp',
        zip: 'application/zip',
        docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        txt: 'text/plain',
        csv: 'text/csv',
      }[ext] || ''
    );
  }

  // ---------------------------------------------------------------- what to do next

  var PDF_STEPS = [
    [
      'request-signatures?mode=me',
      'Sign it',
      'Sign it yourself and download it.',
    ],
    [
      'request-signatures?mode=meothers',
      'Sign it with others',
      'You sign first, then they get an email.',
    ],
    [
      'request-signatures?mode=others',
      'Get it signed by others',
      'They get an email. You get it back signed.',
    ],
    ['compress-pdf', 'Make smaller', 'Easier to email.'],
    [
      'protect-pdf',
      'Add a password',
      'Only people with the password can open it.',
    ],
    ['pdf-multi-tool', 'Pages', 'Merge, reorder, rotate, delete or split.'],
    [
      'redact-pdf',
      'Black out details',
      'Hide private information before sharing.',
    ],
    ['pdf-to-word', 'Turn into Word', 'An editable .docx.'],
    [
      'page-numbers',
      'Add page numbers',
      'Numbers in the corner of every page.',
    ],
    ['summarize-pdf', 'Summarize', 'Key points, written on this device.'],
  ];
  var IMAGE_STEPS = [
    ['image-to-pdf', 'Make a PDF', 'Put the pictures into one PDF.'],
    ['compress-image', 'Make smaller', 'Easier to email or upload.'],
    ['resize-image', 'Resize', 'Pixels, percent, or a post or profile size.'],
    ['convert-image', 'Change the type', 'To JPG, PNG or WebP.'],
    ['remove-photo-info', 'Remove photo info', 'Location, camera and date.'],
    [
      'scan-document',
      'Clean up as a scan',
      'Crop, straighten and remove shadows.',
    ],
  ];
  var OFFICE_STEPS = [
    ['compress-office', 'Make smaller', 'Shrinks the pictures inside.'],
  ];
  var VIDEO_STEPS = [
    ['compress-video', 'Make smaller', 'For email, WhatsApp and uploads.'],
  ];

  function kindOf(name, type) {
    var n = String(name).toLowerCase();
    if (type === 'application/pdf' || /\.pdf$/.test(n)) return 'pdf';
    if (
      /^image\//.test(type || '') ||
      /\.(png|jpe?g|webp|heic|heif|gif|bmp|tiff?|avif)$/.test(n)
    )
      return 'image';
    if (/\.(docx|pptx|xlsx|odt|odp|ods)$/.test(n)) return 'office';
    if (/^video\//.test(type || '') || /\.(mp4|mov|m4v|webm|mkv)$/.test(n))
      return 'video';
    return 'other';
  }

  function stepsFor(kind) {
    var here =
      (location.pathname.match(/\/([^/]+?)(?:\.html)?\/?$/) || [])[1] || '';
    var steps =
      kind === 'pdf'
        ? PDF_STEPS
        : kind === 'image'
          ? IMAGE_STEPS
          : kind === 'office'
            ? OFFICE_STEPS
            : kind === 'video'
              ? VIDEO_STEPS
              : [];
    return steps.filter(function (s) {
      return s[0] !== here;
    });
  }

  function toolHref(page, ids) {
    var parts = String(page).split('?');
    return (
      '/' +
      parts[0] +
      '.html?' +
      (parts[1] ? parts[1] + '&' : '') +
      'ph-file=' +
      encodeURIComponent(ids.join(','))
    );
  }

  // ---------------------------------------------------------------- watching for saved files

  var blobs = new Map();
  function isBlob(o) {
    var t = Object.prototype.toString.call(o);
    return t === '[object Blob]' || t === '[object File]';
  }

  // My documents and the viewer only hand out files that are already kept: don't keep them twice.
  var KEEP_OFF = /^\/(my-documents|view-document)(\.html)?$/.test(
    location.pathname
  );
  var last = { name: '', at: 0 };
  function seen(a) {
    try {
      if (KEEP_OFF || !a || !a.hasAttribute('download') || !a.href) return;
      var name = a.getAttribute('download') || 'file';
      if (last.name === name && Date.now() - last.at < 1500) return;
      var blob = blobs.get(a.href);
      if (!blob && /^data:/.test(a.href)) {
        fetch(a.href)
          .then(function (r) {
            return r.blob();
          })
          .then(function (b) {
            saved(b, name);
          });
      } else if (blob) saved(blob, name);
      else return;
      last = { name: name, at: Date.now() };
    } catch (e) {
      /* never get in the way of a download */
    }
  }

  /**
   * Watch one window for files leaving it: downloads (blob or data links) and the Share sheet.
   * Runs on the page and on same-origin frames inside it, because several tools (Add Stamps,
   * Fill a form, the annotation editor) save from inside a PDF viewer frame.
   */
  function hookWindow(win) {
    try {
      if (!win || win.__phKeep) return;
      win.__phKeep = true;
      var U = win.URL;
      var make = U.createObjectURL;
      var revoke = U.revokeObjectURL;
      U.createObjectURL = function (obj) {
        var url = make.call(U, obj);
        if (isBlob(obj)) blobs.set(url, obj);
        return url;
      };
      U.revokeObjectURL = function (url) {
        // Kept a little longer: a frame may revoke right after clicking its link.
        setTimeout(function () {
          blobs.delete(url);
        }, 4000);
        return revoke.call(U, url);
      };
      if (KEEP_OFF) {
        if (win.navigator.share) {
          var shareOnly = win.navigator.share;
          win.navigator.share = function (data) {
            var q = shareOnly.apply(win.navigator, arguments);
            if (data && data.files && data.files.length) {
              lastShared = data.files[0];
              q.then(shareNote, function () {});
            }
            return q;
          };
        }
        return;
      }
      var A = win.HTMLAnchorElement.prototype;
      var click = A.click;
      A.click = function () {
        seen(this);
        return click.apply(this, arguments);
      };
      var dispatch = A.dispatchEvent;
      A.dispatchEvent = function (ev) {
        if (ev && ev.type === 'click') seen(this);
        return dispatch.apply(this, arguments);
      };
      win.document.addEventListener(
        'click',
        function (e) {
          var a =
            e.target && e.target.closest
              ? e.target.closest('a[download]')
              : null;
          if (a && e.isTrusted) seen(a);
        },
        true
      );
      // A file sent to the Share sheet is kept as soon as it is offered, shared or not
      // (cancelling the sheet, or a browser that refuses, still leaves the file in My documents).
      var nav = win.navigator;
      if (nav.share) {
        var share0 = nav.share;
        nav.share = function (data) {
          try {
            var files =
              data && data.files ? Array.prototype.slice.call(data.files) : [];
            files.forEach(function (f) {
              saved(f, f.name);
            });
          } catch (e) {
            /* sharing goes ahead anyway */
          }
          var p = share0.apply(nav, arguments);
          if (data && data.files && data.files.length) {
            lastShared = data.files[0];
            p.then(shareNote, function () {});
          }
          return p;
        };
      }
    } catch (e) {
      /* a frame we can't reach (another site): leave it */
    }
  }
  hookWindow(window);

  // Android: Chrome gives the other app a temporary copy of a shared file and deletes it after
  // about 10 minutes. An email left as a draft (Gmail keeps a link, not a copy) then can't open
  // the attachment. Say so once per share, with the way round it.
  var lastShared = null;
  function shareNote() {
    if (!/Android/i.test(navigator.userAgent)) return;
    var old = document.querySelector('.ph-share-note');
    if (old) old.remove();
    var n = el('aside', 'ph-share-note');
    n.setAttribute('role', 'status');
    n.appendChild(el('strong', '', 'Send it within 10 minutes'));
    n.appendChild(
      el(
        'span',
        '',
        'Android removes shared files after about 10 minutes, so a draft left for later loses its attachment. To finish later, download the file and attach it from Downloads. It is also kept in My documents.'
      )
    );
    if (lastShared) {
      var em = el('button', 'ph-share-note-mail', 'Email it instead');
      em.type = 'button';
      var f = lastShared;
      em.addEventListener('click', function () {
        n.remove();
        emailFile(f, f.name, f.type);
      });
      n.appendChild(em);
    }
    var x = el('button', 'ph-share-note-x');
    x.type = 'button';
    x.setAttribute('aria-label', 'Close');
    x.innerHTML = '<i class="ph ph-x" aria-hidden="true"></i>';
    x.addEventListener('click', function () {
      n.remove();
    });
    n.appendChild(x);
    document.body.appendChild(n);
    setTimeout(function () {
      n.remove();
    }, 15000);
  }

  function hookFrame(f) {
    if (!f || f.__phFrame) return;
    f.__phFrame = true;
    var go = function () {
      try {
        if (f.contentWindow && f.contentWindow.document)
          hookWindow(f.contentWindow);
      } catch (e) {
        /* cross-origin */
      }
    };
    f.addEventListener('load', go);
    go();
  }
  function scanFrames(root) {
    if (root.tagName === 'IFRAME') hookFrame(root);
    if (root.querySelectorAll)
      Array.prototype.forEach.call(root.querySelectorAll('iframe'), hookFrame);
  }
  if (!KEEP_OFF) {
    new MutationObserver(function (muts) {
      muts.forEach(function (m) {
        Array.prototype.forEach.call(m.addedNodes, function (n) {
          if (n.nodeType === 1) scanFrames(n);
        });
      });
    }).observe(document.documentElement, { childList: true, subtree: true });
    scanFrames(document);
  }

  /** Share a file with the phone's Share sheet. Resolves 'shared', 'cancelled', 'again' (tap again) or 'none'. */
  function shareFile(blob, name, type) {
    var f;
    try {
      f = new File([blob], name || 'file', {
        type: type || blob.type || guessType(name),
      });
    } catch (e) {
      f = null;
    }
    if (
      !f ||
      !navigator.share ||
      !navigator.canShare ||
      !navigator.canShare({ files: [f] })
    )
      return Promise.resolve('none');
    return navigator.share({ files: [f], title: f.name }).then(
      function () {
        return 'shared';
      },
      function (err) {
        var n = err && err.name;
        if (n === 'AbortError') return 'cancelled';
        if (n === 'NotAllowedError') return 'again';
        return 'none';
      }
    );
  }

  function toolName() {
    var h = document.querySelector('main h1, h1');
    var t = (h && h.textContent) || document.title.split('|')[0];
    return t.replace(/\s+/g, ' ').trim().slice(0, 60);
  }

  /**
   * Keep a file in My documents (and the account, when sync is on). The same file kept again
   * (say downloaded, then shared) is kept once. opts.replace: id of an earlier version of the
   * same document to drop once this one is kept (Scan uses it after pages are added or
   * removed). opts.quiet: no "saved" panel. Resolves to the record.
   */
  function keep(blob, name, opts) {
    opts = opts || {};
    if (!blob || !blob.size) return Promise.resolve(null);
    return list()
      .then(function (all) {
        var twin = all.filter(function (r) {
          return (
            r.kept &&
            r.name === name &&
            r.size === blob.size &&
            Date.now() - r.at < 30 * 60000
          );
        })[0];
        return twin || put(blob, name, { tool: opts.tool || toolName() });
      })
      .then(function (rec) {
        if (opts.replace && opts.replace !== rec.id) removeFile(opts.replace);
        setCurrent([rec]);
        if (!opts.quiet) showDone(rec);
        return rec;
      });
  }

  // ---------------------------------------------------------------- naming a kept file
  function nameParts(name) {
    var m = /^(.*?)(\.[A-Za-z0-9]{1,6})?$/.exec(String(name || ''));
    return { base: m[1] || '', ext: m[2] || '' };
  }
  function cleanBase(s) {
    return String(s || '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
  }
  /** Give a kept file a new name; its extension stays. A synced copy takes the new name too. */
  function rename(id, newName) {
    return getAny(id).then(function (rec) {
      if (!rec) throw new Error('That file is not here any more.');
      var ext = nameParts(rec.name).ext;
      var base = cleanBase(newName);
      if (ext && base.toLowerCase().slice(-ext.length) === ext.toLowerCase())
        base = base.slice(0, -ext.length).trim();
      if (!base) throw new Error('Type a name first.');
      if (base + ext === rec.name) return rec;
      rec.name = base + ext;
      return store(rec).then(function () {
        if (rec.kept && syncCached()) uploadSoon(rec);
        var c = getCurrent();
        if (c && inCurrent(rec.id))
          setCurrent(
            c.files.map(function (f) {
              return f.id === rec.id ? rec : f;
            })
          );
        return rec;
      });
    });
  }

  // Several hand-offs of the same file can arrive at once (a download inside a frame, then the
  // page's own); queue them so the "kept once" check sees the first.
  var keepQ = Promise.resolve();
  function saved(blob, name) {
    if (!blob || !blob.size) return;
    keepQ = keepQ
      .then(function () {
        return keep(blob, name);
      })
      .catch(function () {
        /* storage full or blocked: the download itself still happened */
      });
  }

  // ---------------------------------------------------------------- pick from My documents
  // Lets a tool take files already kept in the account (made here, added, or synced from
  // another device) instead of only files on this device. Used by Merge.
  // opts.kind: 'pdf' | 'image' | ... (kindOf); opts.multiple. Resolves to File[] ([] if closed).
  function pickDocuments(opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var done = false;
      var box = el('div', 'ph-mail ph-pick');
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'true');
      box.setAttribute('aria-labelledby', 'ph-pick-h');
      var card = el('div', 'ph-mail-card');
      var head = el('div', 'ph-mail-head');
      var h = el('h2', '', 'From My documents');
      h.id = 'ph-pick-h';
      var x = el('button', 'ph-mail-x');
      x.type = 'button';
      x.setAttribute('aria-label', 'Close');
      x.innerHTML = '<i class="ph ph-x" aria-hidden="true"></i>';
      head.append(h, x);
      var note = el('p', 'ph-mail-note', 'Loading your documents...');
      var search = document.createElement('input');
      search.type = 'search';
      search.className = 'ph-pick-search';
      search.placeholder = 'Search your documents';
      search.setAttribute('aria-label', 'Search your documents');
      search.hidden = true;
      var listEl = el('div', 'ph-pick-list');
      listEl.setAttribute('role', 'group');
      var err = el('p', 'ph-mail-err');
      err.setAttribute('role', 'alert');
      var add = el('button', 'btn-gradient ph-mail-send', 'Add');
      add.type = 'button';
      add.disabled = true;
      card.append(head, note, search, listEl, err, add);
      box.appendChild(card);
      document.body.appendChild(box);

      function finish(files) {
        if (done) return;
        done = true;
        box.remove();
        document.removeEventListener('keydown', keys);
        resolve(files || []);
      }
      function keys(e) {
        if (e.key === 'Escape') finish([]);
      }
      document.addEventListener('keydown', keys);
      x.addEventListener('click', function () {
        finish([]);
      });
      box.addEventListener('click', function (e) {
        if (e.target === box) finish([]);
      });

      var picked = [];
      function syncAdd() {
        add.disabled = !picked.length;
        add.textContent = picked.length
          ? 'Add ' +
            picked.length +
            (picked.length === 1 ? ' document' : ' documents')
          : 'Add';
      }

      // Local files first, plus files synced from other devices that aren't here yet.
      // The same list as My documents: kept files here and synced from other devices.
      listAll()
        .then(function (rows) {
          var seen = {};
          var all = [];
          rows.forEach(function (r) {
            if (!r || seen[r.id] || !r.kept) return;
            if (opts.kind && kindOf(r.name, r.type || '') !== opts.kind) return;
            seen[r.id] = 1;
            all.push(r);
          });
          if (!all.length) {
            note.textContent =
              'No ' +
              (opts.kind === 'pdf' ? 'PDFs' : 'documents') +
              ' in My documents yet. Files you make or save in Paperhaus show up here.';
            return;
          }
          note.textContent = opts.multiple
            ? 'Tick the documents to add, in the order you want them.'
            : 'Pick a document.';
          search.hidden = all.length < 8;
          all.forEach(function (r) {
            var row = el('label', 'ph-pick-row');
            var cb = document.createElement('input');
            cb.type = opts.multiple ? 'checkbox' : 'radio';
            cb.name = 'ph-pick';
            var txt = el('span', 'ph-pick-text');
            txt.appendChild(el('strong', '', r.name));
            txt.appendChild(
              el(
                'small',
                '',
                new Date(r.at).toLocaleDateString(undefined, {
                  month: 'short',
                  day: 'numeric',
                  year: 'numeric',
                }) +
                  (r.size ? ' · ' + size(r.size) : '') +
                  (r.tool ? ' · ' + r.tool : '')
              )
            );
            var order = el('span', 'ph-pick-order');
            order.setAttribute('aria-hidden', 'true');
            row.append(cb, txt, order);
            row.dataset.name = r.name.toLowerCase();
            cb.addEventListener('change', function () {
              if (!opts.multiple) picked = [];
              picked = picked.filter(function (p) {
                return p !== r.id;
              });
              if (cb.checked) picked.push(r.id);
              listEl.querySelectorAll('.ph-pick-row').forEach(function (rowEl) {
                var i = picked.indexOf(rowEl.dataset.id);
                rowEl.querySelector('.ph-pick-order').textContent =
                  opts.multiple && i >= 0 ? String(i + 1) : '';
              });
              syncAdd();
            });
            row.dataset.id = r.id;
            listEl.appendChild(row);
          });
          search.addEventListener('input', function () {
            var q = search.value.trim().toLowerCase();
            listEl.querySelectorAll('.ph-pick-row').forEach(function (rowEl) {
              rowEl.hidden = !!q && rowEl.dataset.name.indexOf(q) < 0;
            });
          });
        })
        .catch(function () {
          note.textContent = 'Could not open My documents. Try again.';
        });

      add.addEventListener('click', function () {
        if (!picked.length) return;
        add.disabled = true;
        add.textContent = 'Getting them...';
        err.textContent = '';
        Promise.all(picked.map(getAny)).then(function (recs) {
          var files = recs
            .filter(function (r) {
              return r && r.blob;
            })
            .map(function (r) {
              return new File([r.blob], r.name, {
                type: r.type || r.blob.type,
                lastModified: r.at,
              });
            });
          if (files.length < picked.length) {
            err.textContent = files.length
              ? 'Some documents could not be fetched (another device may not have synced yet). The rest were added.'
              : 'Could not get those documents. Check your connection and try again.';
            if (!files.length) {
              syncAdd();
              return;
            }
            setTimeout(function () {
              finish(files);
            }, 1800);
            return;
          }
          finish(files);
        });
      });
    });
  }

  // ---------------------------------------------------------------- Email it
  // Send a file as an attachment from the person's connected Gmail (the same connection Sign
  // uses, gmail.send only). Unlike the phone's Share sheet, nothing depends on another app
  // holding a temporary copy: the email leaves straight away. The browser builds the email
  // body (text + attachment); /api/mail/file adds the headers and hands it to Gmail.

  var MAIL_MAX = 18 * 1024 * 1024; // Gmail's 25 MB limit counts the attachment after encoding
  var mailBox = null;

  function mailJSON(url, opts) {
    return fetch(
      url,
      Object.assign({ credentials: 'same-origin' }, opts || {})
    ).then(function (r) {
      return r.json().then(
        function (j) {
          j.httpStatus = r.status;
          return j;
        },
        function () {
          return { httpStatus: r.status };
        }
      );
    });
  }
  function recentTo() {
    try {
      return JSON.parse(
        localStorage.getItem('paperhaus-mail-to') || '[]'
      ).slice(0, 8);
    } catch (e) {
      return [];
    }
  }
  function rememberTo(list) {
    try {
      var all = list.concat(
        recentTo().filter(function (x) {
          return list.indexOf(x) < 0;
        })
      );
      localStorage.setItem(
        'paperhaus-mail-to',
        JSON.stringify(all.slice(0, 8))
      );
    } catch (e) {
      /* fine without it */
    }
  }
  function toast(text) {
    var t = document.querySelector('.ph-toast') || el('div', 'ph-toast');
    t.setAttribute('role', 'status');
    t.textContent = text;
    if (!t.parentNode) document.body.appendChild(t);
    clearTimeout(toast.timer);
    toast.timer = setTimeout(function () {
      t.remove();
    }, 3200);
  }

  function closeMail() {
    if (mailBox) mailBox.remove();
    mailBox = null;
    document.removeEventListener('keydown', mailKeys);
  }
  function mailKeys(e) {
    if (e.key === 'Escape') closeMail();
  }

  /** Open the Email it form for a file (Blob or File). */
  function emailFile(blob, name, type) {
    closeMail();
    if (!blob) return;
    name = name || blob.name || 'file';
    var box = el('div', 'ph-mail');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'ph-mail-h');
    var card = el('form', 'ph-mail-card');
    card.noValidate = true;
    var head = el('div', 'ph-mail-head');
    var h = el('h2', '', 'Email it');
    h.id = 'ph-mail-h';
    var x = el('button', 'ph-mail-x');
    x.type = 'button';
    x.setAttribute('aria-label', 'Close');
    x.innerHTML = '<i class="ph ph-x" aria-hidden="true"></i>';
    x.addEventListener('click', closeMail);
    head.append(h, x);
    var file = el('p', 'ph-mail-file');
    file.innerHTML = '<i class="ph ph-paperclip" aria-hidden="true"></i>';
    file.appendChild(el('span', '', name + ' · ' + size(blob.size)));
    var bodyHost = el('div', 'ph-mail-body');
    card.append(head, file, bodyHost);
    box.appendChild(card);
    box.addEventListener('click', function (e) {
      if (e.target === box) closeMail();
    });
    document.body.appendChild(box);
    document.addEventListener('keydown', mailKeys);
    mailBox = box;

    function say(text) {
      bodyHost.textContent = '';
      bodyHost.appendChild(el('p', 'ph-mail-note', text));
    }
    if (blob.size > MAIL_MAX) {
      say(
        'This file is ' +
          size(blob.size) +
          '. Gmail takes files up to about 18 MB, so make it smaller first (Make smaller), or use Share.'
      );
      return;
    }
    say('Getting your Gmail...');
    var load = function () {
      return mailJSON('/api/mail/status').then(
        function (st) {
          if (!mailBox || mailBox !== box) return;
          if (!st.configured)
            return say(
              'Sending email is not set up on this Paperhaus. Use Share or Download instead.'
            );
          if (!st.connected || !st.accounts || !st.accounts.length)
            return askConnect();
          form(st);
        },
        function () {
          say(
            'Could not reach Paperhaus. Check your connection and try again.'
          );
        }
      );
    };

    function askConnect() {
      bodyHost.textContent = '';
      bodyHost.appendChild(
        el(
          'p',
          'ph-mail-note',
          'Connect your Gmail to send files from your own address. Paperhaus only gets permission to send email, not to read it.'
        )
      );
      var b = el('button', 'btn-gradient ph-mail-send', 'Connect Gmail');
      b.type = 'button';
      b.addEventListener('click', function () {
        var w = window.open(
          '/api/mail/connect',
          'paperhaus-gmail',
          'width=520,height=680'
        );
        if (!w)
          return say(
            'Your browser blocked the Google sign-in window. Allow pop-ups for Paperhaus and try again.'
          );
        var finish = function () {
          window.removeEventListener('message', onMsg);
          clearInterval(timer);
          load();
        };
        var onMsg = function (e) {
          if (e.origin === location.origin && e.data && e.data.paperhausGmail)
            finish();
        };
        window.addEventListener('message', onMsg);
        var timer = setInterval(function () {
          if (w.closed) finish();
        }, 800);
      });
      bodyHost.appendChild(b);
    }

    function field(label, input) {
      var l = el('label', 'ph-mail-field');
      l.appendChild(el('span', '', label));
      l.appendChild(input);
      return l;
    }

    function form(st) {
      bodyHost.textContent = '';
      var to = document.createElement('input');
      to.type = 'email';
      to.multiple = true;
      to.required = true;
      to.autocomplete = 'email';
      to.placeholder = 'name@example.com';
      to.setAttribute('inputmode', 'email');
      var list = document.createElement('datalist');
      list.id = 'ph-mail-recent';
      recentTo().forEach(function (a) {
        var o = document.createElement('option');
        o.value = a;
        list.appendChild(o);
      });
      to.setAttribute('list', list.id);
      var subj = document.createElement('input');
      subj.type = 'text';
      subj.value = name.replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[_]+/g, ' ');
      var msg = document.createElement('textarea');
      msg.rows = 3;
      msg.value = 'Hi,\n\nHere is ' + name + '.\n';
      bodyHost.append(
        field('To', to),
        list,
        field('Subject', subj),
        field('Message', msg)
      );
      var from = null;
      if (st.accounts.length > 1) {
        from = document.createElement('select');
        st.accounts.forEach(function (a) {
          var o = document.createElement('option');
          o.value = a.gmail;
          o.textContent = a.gmail;
          if (a.gmail === st.primary) o.selected = true;
          from.appendChild(o);
        });
        bodyHost.appendChild(field('From', from));
      } else {
        bodyHost.appendChild(
          el('p', 'ph-mail-from', 'Sends from ' + st.accounts[0].gmail)
        );
      }
      var err = el('p', 'ph-mail-err');
      err.setAttribute('role', 'alert');
      var send = el('button', 'btn-gradient ph-mail-send', 'Send');
      send.type = 'submit';
      bodyHost.append(err, send);
      to.addEventListener('input', function () {
        err.textContent = '';
      });
      setTimeout(function () {
        to.focus();
      }, 50);

      card.onsubmit = function (e) {
        e.preventDefault();
        err.textContent = '';
        var addrs = to.value.split(/[,;\s]+/).filter(Boolean);
        var bad = addrs.filter(function (a) {
          return !/^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/.test(
            a
          );
        });
        if (!addrs.length)
          return ((err.textContent = 'Add who it goes to.'), to.focus());
        if (bad.length)
          return (
            (err.textContent = 'Check this address: ' + bad[0]),
            to.focus()
          );
        if (addrs.length > 20)
          return (err.textContent = 'Up to 20 people at a time.');
        send.disabled = true;
        send.textContent = 'Sending...';
        mimeBody(blob, name, type || blob.type || guessType(name), msg.value)
          .then(function (m) {
            return fetch('/api/mail/file', {
              method: 'POST',
              credentials: 'same-origin',
              headers: {
                'content-type': 'application/octet-stream',
                'x-ph-to': encodeURIComponent(addrs.join(',')),
                'x-ph-subject': encodeURIComponent(subj.value.trim() || name),
                'x-ph-from': encodeURIComponent(
                  from ? from.value : st.accounts[0].gmail
                ),
                'x-ph-boundary': encodeURIComponent(m.boundary),
              },
              body: m.body,
            }).then(function (r) {
              return r
                .json()
                .catch(function () {
                  return {};
                })
                .then(function (j) {
                  if (!r.ok) throw j;
                  return j;
                });
            });
          })
          .then(function (j) {
            rememberTo(addrs);
            closeMail();
            toast(
              'Sent to ' + addrs.join(', ') + (j.from ? ' from ' + j.from : '')
            );
          })
          .catch(function (j) {
            send.disabled = false;
            send.textContent = 'Send';
            var code = j && j.error;
            if (code === 'gmail_not_connected') return askConnect();
            err.textContent =
              code === 'too_big'
                ? 'Gmail would not take a file this big. Make it smaller first.'
                : code === 'bad_recipient'
                  ? 'Gmail did not accept one of those addresses.'
                  : code === 'gmail_not_allowed'
                    ? 'Gmail did not allow sending. Connect Gmail again on the Sign page and try once more.'
                    : 'Could not send it. Check your connection and try again.';
          });
      };
    }
    load();
  }

  /** The email body Gmail gets: a text part and the file, base64, with a random boundary. */
  function mimeBody(blob, name, type, text) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onerror = function () {
        reject({ error: 'read_failed' });
      };
      fr.onload = function () {
        var data = String(fr.result);
        data = data.slice(data.indexOf(',') + 1);
        var boundary =
          'ph' +
          Date.now().toString(36) +
          Math.random().toString(36).slice(2, 12);
        var safe = String(name)
          .replace(/[\r\n"\\]+/g, ' ')
          .slice(0, 180);
        var ascii = /^[\x20-\x7e]*$/.test(safe);
        var star = encodeURIComponent(safe).replace(/['()*]/g, function (c) {
          return '%' + c.charCodeAt(0).toString(16).toUpperCase();
        });
        var textB64 = btoa(unescape(encodeURIComponent(text || ''))).replace(
          /.{1,76}/g,
          '$&\r\n'
        );
        var parts = [
          '--' + boundary + '\r\n',
          'Content-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n',
          textB64,
          '--' + boundary + '\r\n',
          'Content-Type: ' +
            String(type || 'application/octet-stream').replace(
              /[^\w.+\/-]/g,
              ''
            ) +
            '; name="' +
            (ascii ? safe : 'file') +
            '"\r\n',
          'Content-Disposition: attachment; filename="' +
            (ascii ? safe : 'file') +
            '"' +
            (ascii ? '' : "; filename*=UTF-8''" + star) +
            '\r\n',
          'Content-Transfer-Encoding: base64\r\n\r\n',
        ];
        for (var i = 0; i < data.length; i += 76 * 4096)
          parts.push(
            data.slice(i, i + 76 * 4096).replace(/.{1,76}/g, '$&\r\n')
          );
        parts.push('--' + boundary + '--\r\n');
        resolve({ boundary: boundary, body: new Blob(parts) });
      };
      fr.readAsDataURL(blob);
    });
  }

  // ---------------------------------------------------------------- the "keep working" panel

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }

  function size(n) {
    return n < 1024 * 1024
      ? Math.max(1, Math.round(n / 1024)) + ' KB'
      : (n / 1048576).toFixed(1) + ' MB';
  }

  var panel = null;
  function closeDone() {
    if (panel) panel.remove();
    panel = null;
  }

  function showDone(rec) {
    closeDone();
    var steps = stepsFor(kindOf(rec.name, rec.type));
    panel = el('aside', 'ph-done');
    panel.setAttribute('role', 'status');
    panel.setAttribute('aria-label', 'File ready');
    var head = el('div', 'ph-done-head');
    var ok = el('span', 'ph-done-ok');
    ok.innerHTML = '<i class="ph ph-check" aria-hidden="true"></i>';
    head.appendChild(ok);
    var title = el('div', 'ph-done-title');
    var nameRow = el('div', 'ph-done-name');
    var nameText = el('strong', '', rec.name);
    nameRow.appendChild(nameText);
    var renameBtn = el('button', 'ph-done-rename');
    renameBtn.type = 'button';
    renameBtn.setAttribute('aria-label', 'Rename ' + rec.name);
    renameBtn.innerHTML =
      '<i class="ph ph-pencil-simple" aria-hidden="true"></i> Rename';
    nameRow.appendChild(renameBtn);
    title.appendChild(nameRow);
    var where =
      syncCached() && rec.size <= SYNC_LIMIT
        ? 'saved to My documents'
        : 'saved to My documents on this device';
    title.appendChild(el('span', '', size(rec.size) + ' · ' + where));
    head.appendChild(title);
    var x = el('button', 'ph-done-x');
    x.type = 'button';
    x.setAttribute('aria-label', 'Close');
    x.innerHTML = '<i class="ph ph-x" aria-hidden="true"></i>';
    x.addEventListener('click', closeDone);
    head.appendChild(x);
    panel.appendChild(head);

    // Name it: the file in My documents (and what Email, Share and the next tools use) takes
    // the new name; the copy already downloaded keeps its old one, so offer it again.
    var form = el('form', 'ph-done-form');
    form.hidden = true;
    var label = el('label', 'ph-done-field');
    label.appendChild(el('span', '', 'Name'));
    var box = el('span', 'ph-done-box');
    var input = el('input');
    input.type = 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.maxLength = 120;
    box.appendChild(input);
    var extText = nameParts(rec.name).ext;
    if (extText) box.appendChild(el('span', 'ph-done-ext', extText));
    label.appendChild(box);
    form.appendChild(label);
    var formBtns = el('div', 'ph-done-formbtns');
    var cancelBtn = el('button', 'ph-done-cancel', 'Cancel');
    cancelBtn.type = 'button';
    var saveBtn = el('button', 'ph-done-save', 'Save name');
    saveBtn.type = 'submit';
    formBtns.appendChild(cancelBtn);
    formBtns.appendChild(saveBtn);
    form.appendChild(formBtns);
    var note = el('p', 'ph-done-note');
    note.hidden = true;
    form.appendChild(note);
    panel.appendChild(form);
    var again = el('button', 'ph-done-again');
    again.type = 'button';
    again.hidden = true;
    again.innerHTML =
      '<i class="ph ph-download-simple" aria-hidden="true"></i> <span></span>';
    panel.appendChild(again);

    function openRename() {
      panel.classList.add('is-held');
      input.value = nameParts(rec.name).base;
      note.hidden = true;
      form.hidden = false;
      nameRow.hidden = true;
      input.focus();
      input.select();
    }
    function closeRename() {
      form.hidden = true;
      nameRow.hidden = false;
      renameBtn.focus();
    }
    renameBtn.addEventListener('click', openRename);
    cancelBtn.addEventListener('click', closeRename);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeRename();
      }
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      saveBtn.disabled = true;
      rename(rec.id, input.value).then(
        function (r) {
          saveBtn.disabled = false;
          rec.name = r.name;
          nameText.textContent = r.name;
          renameBtn.setAttribute('aria-label', 'Rename ' + r.name);
          closeRename();
          again.querySelector('span').textContent = 'Download as ' + r.name;
          again.hidden = false;
          toast('Renamed to ' + r.name);
        },
        function (err) {
          saveBtn.disabled = false;
          note.textContent = (err && err.message) || 'Could not rename it.';
          note.hidden = false;
        }
      );
    });
    again.addEventListener('click', function () {
      getAny(rec.id).then(function (r) {
        var blob = (r && r.blob) || rec.blob;
        if (!blob) return;
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = rec.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () {
          URL.revokeObjectURL(url);
        }, 4000);
      });
    });

    var mailBtn = el('button', 'ph-done-mail');
    mailBtn.type = 'button';
    mailBtn.innerHTML =
      '<i class="ph ph-envelope-simple" aria-hidden="true"></i> Email it';
    mailBtn.addEventListener('click', function () {
      if (!panel) return;
      panel.classList.remove('is-compact-closing');
      getAny(rec.id).then(
        function (r) {
          emailFile((r && r.blob) || rec.blob, rec.name, rec.type);
        },
        function () {
          emailFile(rec.blob, rec.name, rec.type);
        }
      );
    });
    panel.appendChild(mailBtn);
    // Pages that list their own results (image tools, ZIP, QR) get a short note that closes itself.
    var compact = !!document.querySelector(
      'meta[name="ph-done"][content="compact"]'
    );
    if (compact) {
      panel.classList.add('is-compact');
      var mine = panel;
      var held = false;
      mine.addEventListener('pointerenter', function () {
        held = true;
      });
      mine.addEventListener('focusin', function () {
        held = true;
      });
      setTimeout(function () {
        if (panel === mine && !held && !mine.classList.contains('is-held'))
          closeDone();
      }, 4500);
    }
    if (steps.length && !compact) {
      panel.appendChild(
        el('div', 'ph-done-label', 'Keep working on this file')
      );
      var grid = el('div', 'ph-done-steps');
      steps.slice(0, 6).forEach(function (s) {
        var a = el('a', 'ph-done-step');
        a.href = toolHref(s[0], [rec.id]);
        a.appendChild(el('strong', '', s[1]));
        a.appendChild(el('span', '', s[2]));
        grid.appendChild(a);
      });
      panel.appendChild(grid);
    }
    document.body.appendChild(panel);
  }

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeDone();
  });

  // ---------------------------------------------------------------- receiving a file

  function pickerFor() {
    return (
      document.getElementById('file-input') ||
      document.getElementById('pdf-file-input') ||
      document.getElementById('es-file') ||
      document.getElementById('mt-file') ||
      document.getElementById('sc-import') ||
      document.querySelector('main input[type="file"]') ||
      document.querySelector('input[type="file"]')
    );
  }

  function receive() {
    var params = new URLSearchParams(location.search);
    var ids = (params.get('ph-file') || '')
      .split(',')
      .filter(Boolean)
      .slice(0, 20);
    if (!ids.length) return;
    params.delete('ph-file');
    var rest = params.toString();
    history.replaceState(
      null,
      '',
      location.pathname + (rest ? '?' + rest : '') + location.hash
    );
    loadInto(ids);
  }

  /** Put these files into the page's file picker, as if the person chose them. */
  function loadInto(ids, onlyIfFits) {
    Promise.all(ids.map(getAny)).then(function (recs) {
      var files = recs.filter(Boolean).map(function (r) {
        return new File([r.blob], r.name, {
          type: r.type || r.blob.type,
          lastModified: r.at,
        });
      });
      if (!files.length) return;
      var tries = 0;
      (function hand() {
        var input = pickerFor();
        // Wait until the tool has wired up its picker (it runs after this script).
        if (!input || (document.readyState !== 'complete' && tries < 40)) {
          if (tries++ < 60) setTimeout(hand, 150);
          return;
        }
        var fit = files.filter(function (f) {
          return accepts(input, f);
        });
        if (onlyIfFits && !fit.length) return;
        if (!onlyIfFits) fit = files;
        setTimeout(function () {
          try {
            var dt = new DataTransfer();
            (input.multiple ? fit : fit.slice(0, 1)).forEach(function (f) {
              dt.items.add(f);
            });
            autoLoading = true;
            input.files = dt.files;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
          } catch (e) {
            /* very old browser: the person picks the file as usual */
          }
          setTimeout(function () {
            autoLoading = false;
          }, 400);
        }, 250);
      })();
    });
  }

  // ---------------------------------------------------------------- phone tab bar (every page)

  var TABS = [
    ['/', 'ph-house', 'Home', /^\/(index(\.html)?)?$/],
    ['/scan-document.html', 'ph-scan', 'Scan', /^\/scan-document/],
    [
      '/request-signatures.html',
      'ph-signature',
      'Sign',
      /^\/(request-signatures|sign-pdf)/,
    ],
    ['/#all-tools', 'ph-squares-four', 'Tools', null],
    ['/#ph-recent', 'ph-clock-counter-clockwise', 'Recent', null],
  ];

  function tabbar() {
    // Normally already in the page (written in at build time); made here only as a fallback.
    if (!document.querySelector('.ph-tabbar')) makeTabbar();
    // On the home page, light up Recent or Tools when the page is scrolled to them by the tab.
    function mark() {
      if (!/^\/(index(\.html)?)?$/.test(location.pathname)) return;
      var want =
        location.hash === '#ph-recent'
          ? '/#ph-recent'
          : location.hash === '#all-tools'
            ? '/#all-tools'
            : '/';
      document.querySelectorAll('.ph-tabbar a').forEach(function (a) {
        if (a.getAttribute('href') === want)
          a.setAttribute('aria-current', 'page');
        else a.removeAttribute('aria-current');
      });
    }
    mark();
    window.addEventListener('hashchange', mark);
    // Out of the way while typing, so it does not ride on top of the phone keyboard.
    // It comes back a moment after typing ends: a tap on a button where the bar sits (Share,
    // Download) ends the typing, and a bar back at once would take the tap's release instead.
    var typingTimer = 0;
    document.addEventListener('focusin', function (e) {
      if (
        e.target &&
        e.target.matches &&
        e.target.matches(
          'input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]), textarea, select, [contenteditable="true"]'
        )
      ) {
        clearTimeout(typingTimer);
        document.body.classList.add('ph-typing');
      }
    });
    document.addEventListener('focusout', function () {
      clearTimeout(typingTimer);
      typingTimer = setTimeout(function () {
        document.body.classList.remove('ph-typing');
      }, 600);
    });
  }

  function makeTabbar() {
    var nav = el('nav', 'ph-tabbar');
    nav.setAttribute('aria-label', 'Quick actions');
    TABS.forEach(function (t) {
      var a = el('a');
      a.href = t[0];
      a.innerHTML = '<i class="ph ' + t[1] + '" aria-hidden="true"></i>';
      a.appendChild(document.createTextNode(t[2]));
      if (t[3] && t[3].test(location.pathname))
        a.setAttribute('aria-current', 'page');
      nav.appendChild(a);
    });
    document.body.appendChild(nav);
    document.body.classList.add('ph-has-tabbar');
  }

  window.paperhausFlow = {
    list: list,
    listAll: listAll,
    get: get,
    getAny: getAny,
    put: put,
    clear: clear,
    kindOf: kindOf,
    toolHref: toolHref,
    showDone: showDone,
    syncStatus: syncStatus,
    syncCached: syncCached,
    setSync: setSync,
    catchUp: catchUp,
    putRecord: putRecord,
    deleteRecord: deleteRecord,
    listRecords: listRecords,
    localSent: localSent,
    removeFile: removeFile,
    openSearch: openSearch,
    getCurrent: getCurrent,
    setCurrent: setCurrent,
    clearCurrent: clearCurrent,
    useFiles: useFiles,
    shareFile: shareFile,
    emailFile: emailFile,
    pickDocuments: pickDocuments,
    rename: rename,
    keep: function (blob, name, opts) {
      var p = keepQ.then(function () {
        return keep(blob, name, opts);
      });
      keepQ = p.catch(function () {});
      return p;
    },
    syncLimit: SYNC_LIMIT,
  };

  // ---------------------------------------------------------------- search everything
  // One search box (header button, or press /) for tools, your files and the documents
  // you sent for signature. Tools come from /tools-index.json, written by kit/build.mjs.
  var toolsP = null;
  function toolList() {
    if (!toolsP) {
      toolsP = fetch('/tools-index.json?v=' + BUILD_V, {
        credentials: 'same-origin',
      })
        .then(function (r) {
          return r.ok ? r.json() : [];
        })
        .catch(function () {
          toolsP = null;
          return [];
        });
    }
    return toolsP;
  }
  var SYNONYMS = {
    shrink: 'compress',
    smaller: 'compress',
    combine: 'merge',
    join: 'merge',
    signature: 'sign',
    esign: 'sign',
    picture: 'image',
    photo: 'image',
    jpg: 'jpg',
    word: 'word',
    excel: 'excel',
    lock: 'password',
    unlock: 'password',
    hide: 'redact',
    'black out': 'redact',
  };
  function terms(q) {
    q = String(q || '')
      .toLowerCase()
      .trim();
    Object.keys(SYNONYMS).forEach(function (k) {
      if (q.indexOf(k) !== -1) q += ' ' + SYNONYMS[k];
    });
    return q.split(/\s+/).filter(Boolean);
  }
  function score(text, words) {
    text = String(text || '').toLowerCase();
    var hit = 0;
    words.forEach(function (w) {
      if (text.indexOf(w) !== -1) hit++;
    });
    return hit;
  }

  var searchBox = null;
  function openSearch() {
    if (searchBox) return;
    var wrap = el('div', 'ph-search-wrap');
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-label', 'Search');
    var panel = el('div', 'ph-search');
    var row = el('div', 'ph-search-row');
    row.innerHTML = '<i class="ph ph-magnifying-glass" aria-hidden="true"></i>';
    var input = el('input', 'ph-search-input');
    input.type = 'search';
    input.placeholder = 'Search tools and your documents';
    input.setAttribute('aria-label', 'Search tools and your documents');
    row.appendChild(input);
    var close = el('button', 'ph-search-close', 'Close');
    close.type = 'button';
    row.appendChild(close);
    panel.appendChild(row);
    var results = el('div', 'ph-search-results');
    panel.appendChild(results);
    wrap.appendChild(panel);
    document.body.appendChild(wrap);
    document.documentElement.classList.add('ph-search-open');
    searchBox = wrap;
    setTimeout(function () {
      input.focus();
    }, 30);

    function done() {
      wrap.remove();
      document.documentElement.classList.remove('ph-search-open');
      searchBox = null;
    }
    close.addEventListener('click', done);
    wrap.addEventListener('click', function (e) {
      if (e.target === wrap) done();
    });
    wrap.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') done();
      if (e.key === 'Enter') {
        var first = results.querySelector('a');
        if (first) first.click();
      }
    });

    // Gather once: tools, files (here and synced), sent for signature.
    var data = Promise.all([
      toolList(),
      listAll().catch(function () {
        return [];
      }),
      localSent().catch(function () {
        return [];
      }),
      listRecords('sent').catch(function () {
        return [];
      }),
    ]).then(function (all) {
      var byId = {};
      var gone = {};
      all[3].forEach(function (r) {
        if (r && r.gone) gone[r.id] = 1;
        else if (r && r.id) byId[r.id] = r;
      });
      all[2].forEach(function (r) {
        if (r && r.id) byId[r.id] = r;
      });
      var now = Date.now();
      return {
        tools: all[0],
        files: all[1].filter(function (r) {
          return r.kept;
        }),
        sent: Object.keys(byId)
          .map(function (k) {
            return byId[k];
          })
          .filter(function (x) {
            return !gone[x.id] && (x.retainUntil || x.expires || 0) > now;
          }),
      };
    });

    function section(title, items) {
      if (!items.length) return;
      results.appendChild(el('div', 'ph-search-head', title));
      items.forEach(function (it) {
        var a = el('a', 'ph-search-item');
        a.href = it.href;
        a.innerHTML = '<i class="ph ' + it.icon + '" aria-hidden="true"></i>';
        var t = el('span', 'ph-search-text');
        t.appendChild(el('strong', '', it.name));
        if (it.sub) t.appendChild(el('span', '', it.sub));
        a.appendChild(t);
        results.appendChild(a);
      });
    }
    function draw() {
      var q = input.value;
      var words = terms(q);
      data.then(function (d) {
        if (input.value !== q) return;
        results.textContent = '';
        if (!words.length) {
          section(
            'Recent files',
            d.files.slice(0, 4).map(function (r) {
              return {
                href: '/view-document.html?id=' + encodeURIComponent(r.id),
                icon: 'ph-file',
                name: r.name,
                sub: r.tool || '',
              };
            })
          );
          results.appendChild(
            el(
              'p',
              'ph-search-hint',
              'Type what you want to do, like "compress", "merge" or "sign", or the name of a document.'
            )
          );
          return;
        }
        var tools = d.tools
          .map(function (t) {
            return { t: t, s: score(t.name, words) * 3 + score(t.sub, words) };
          })
          .filter(function (x) {
            return x.s > 0;
          })
          .sort(function (a, b) {
            return b.s - a.s;
          })
          .slice(0, 8)
          .map(function (x) {
            return {
              href: '/' + x.t.href,
              icon: x.t.icon,
              name: x.t.name,
              sub: x.t.sub,
            };
          });
        var files = d.files
          .filter(function (r) {
            return score(r.name + ' ' + (r.tool || ''), words) > 0;
          })
          .slice(0, 6)
          .map(function (r) {
            return {
              href: '/view-document.html?id=' + encodeURIComponent(r.id),
              icon: 'ph-file',
              name: r.name,
              sub:
                (r.tool ? r.tool + ' · ' : '') +
                new Date(r.at).toLocaleDateString(),
            };
          });
        var sent = d.sent
          .filter(function (x) {
            return score(x.title, words) > 0;
          })
          .slice(0, 6)
          .map(function (x) {
            return {
              href: '/request-signatures.html#documents',
              icon: 'ph-signature',
              name: x.title,
              sub:
                'Sent for signature · ' +
                new Date(x.createdAt).toLocaleDateString(),
            };
          });
        section('Your files', files);
        section('Sent for signature', sent);
        section('Tools', tools);
        if (!tools.length && !files.length && !sent.length)
          results.appendChild(
            el(
              'p',
              'ph-search-hint',
              'Nothing found. Try another word, like "pdf to word" or "rotate".'
            )
          );
      });
    }
    input.addEventListener('input', draw);
    draw();
  }

  function searchButton() {
    var tries = 0;
    (function place() {
      var bar = document.getElementById('ph-bar');
      if (!bar) {
        if (++tries < 40) setTimeout(place, 100);
        return;
      }
      if (document.getElementById('ph-search-btn')) return;
      var b = el('button', 'ph-search-btn');
      b.id = 'ph-search-btn';
      b.type = 'button';
      b.setAttribute('aria-label', 'Search tools and documents');
      b.innerHTML =
        '<i class="ph ph-magnifying-glass" aria-hidden="true"></i><span>Search</span>';
      b.addEventListener('click', openSearch);
      bar.insertBefore(b, bar.firstChild);
    })();
    document.addEventListener('keydown', function (e) {
      var t = e.target;
      var typing =
        t &&
        (t.tagName === 'INPUT' ||
          t.tagName === 'TEXTAREA' ||
          t.isContentEditable);
      if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        openSearch();
      }
    });
  }

  // ---------------------------------------------------------------- the document you're working on
  // Once you open, upload or save a document, every tool you go to offers it in one tap
  // ("Use <name>?" with Use it / Start new) until you remove it or a couple of hours pass.
  // Tools never load it silently, so a new task never starts with an old file in it.
  // Kept in this browser. The Scan page starts clean and never offers it.
  var CUR_KEY = 'ph-current';
  var CUR_TTL = 2 * 3600000;
  var autoLoading = false;
  var offerOpen = false;
  var SCAN_PAGE = /^\/scan-document(\.html)?$/.test(location.pathname);
  var NOT_TOOLS =
    /^\/(index(\.html)?|my-documents(\.html)?|view-document(\.html)?|people(\.html)?|privacy(\.html)?|about(\.html)?)?$/;

  function getCurrent() {
    try {
      var c = JSON.parse(localStorage.getItem(CUR_KEY) || 'null');
      if (
        c &&
        Array.isArray(c.files) &&
        c.files.length &&
        Date.now() - c.at < CUR_TTL
      )
        return c;
    } catch (e) {
      /* fine */
    }
    return null;
  }
  function inCurrent(id) {
    var c = getCurrent();
    return !!(
      c &&
      c.files.some(function (f) {
        return f.id === id;
      })
    );
  }
  function setCurrent(recs) {
    recs = (recs || []).filter(Boolean).slice(0, 20);
    if (!recs.length) return;
    offerOpen = false;
    try {
      localStorage.setItem(
        CUR_KEY,
        JSON.stringify({
          at: Date.now(),
          files: recs.map(function (r) {
            return { id: r.id, name: r.name, type: r.type, size: r.size };
          }),
        })
      );
    } catch (e) {
      /* fine */
    }
    currentBar();
  }
  function clearCurrent() {
    var c = getCurrent();
    offerOpen = false;
    try {
      localStorage.removeItem(CUR_KEY);
    } catch (e) {
      /* fine */
    }
    currentBar();
    // Copies made only for working on (not saved files) go too.
    if (c)
      list().then(function (all) {
        var temp = all.filter(function (r) {
          return (
            !r.kept &&
            c.files.some(function (f) {
              return f.id === r.id;
            })
          );
        });
        if (temp.length)
          tx('readwrite', function (s) {
            temp.forEach(function (r) {
              s.delete(r.id);
            });
          });
      });
  }
  /** Files the person chose (any file picker, or dropped on Home) become the current ones. */
  function useFiles(files, tool) {
    files = Array.prototype.slice
      .call(files || [])
      .filter(function (f) {
        return f && f.size && f.size < 200 * 1024 * 1024;
      })
      .slice(0, 20);
    if (!files.length) return Promise.resolve([]);
    var c = getCurrent();
    var same =
      c &&
      c.files.length === files.length &&
      files.every(function (f, i) {
        return c.files[i].name === f.name && c.files[i].size === f.size;
      });
    if (same) return Promise.resolve([]);
    return Promise.all(
      files.map(function (f) {
        return put(f, f.name, { tool: tool || toolName(), temp: true });
      })
    ).then(function (recs) {
      setCurrent(recs);
      return recs;
    });
  }
  function accepts(input, f) {
    var acc = String((input && input.accept) || '')
      .toLowerCase()
      .split(',')
      .map(function (x) {
        return x.trim();
      })
      .filter(Boolean);
    if (!acc.length) return true;
    var name = String(f.name || '').toLowerCase();
    var type = String(f.type || '').toLowerCase();
    return acc.some(function (a) {
      if (a.charAt(0) === '.') return name.slice(-a.length) === a;
      if (a.slice(-2) === '/*') return type.indexOf(a.slice(0, -1)) === 0;
      return type === a;
    });
  }

  function currentBar() {
    var bar = document.getElementById('ph-current');
    var c = getCurrent();
    if (!c || SCAN_PAGE || document.body.classList.contains('es-signer-page')) {
      if (bar) bar.remove();
      document.body.classList.remove('ph-has-current');
      return;
    }
    if (!bar) {
      bar = el('div', 'ph-current');
      bar.id = 'ph-current';
      bar.setAttribute('role', 'status');
      document.body.appendChild(bar);
    }
    document.body.classList.add('ph-has-current');
    bar.textContent = '';
    bar.classList.toggle('is-offer', offerOpen);
    if (offerOpen) return offerBar(bar, c);
    var open = el('a', 'ph-current-open');
    open.href = '/view-document.html?id=' + encodeURIComponent(c.files[0].id);
    open.innerHTML = '<i class="ph ph-file-text" aria-hidden="true"></i>';
    var t = el('span', 'ph-current-text');
    t.appendChild(el('small', '', 'Working on'));
    t.appendChild(
      el(
        'strong',
        '',
        c.files[0].name +
          (c.files.length > 1 ? ' +' + (c.files.length - 1) + ' more' : '')
      )
    );
    open.appendChild(t);
    bar.appendChild(open);
    var x = el('button', 'ph-current-x');
    x.type = 'button';
    x.setAttribute('aria-label', 'Stop working on this document');
    x.innerHTML =
      '<i class="ph ph-x" aria-hidden="true"></i><span>Remove</span>';
    x.addEventListener('click', function () {
      var onTool = !NOT_TOOLS.test(location.pathname) && pickerFor();
      clearCurrent();
      // Start the tool over without it.
      if (onTool) location.reload();
    });
    bar.appendChild(x);
  }

  /** On a tool page: "Use <name>?" with Use it (load it into the tool) or Start new (forget it). */
  function offerBar(bar, c) {
    var name =
      c.files[0].name +
      (c.files.length > 1 ? ' and ' + (c.files.length - 1) + ' more' : '');
    var t = el('span', 'ph-current-text');
    t.appendChild(el('small', '', 'Continue with your last file?'));
    t.appendChild(el('strong', '', name));
    bar.appendChild(t);
    var acts = el('div', 'ph-current-acts');
    var use = el('button', 'ph-current-use', 'Use it');
    use.type = 'button';
    use.addEventListener('click', function () {
      offerOpen = false;
      currentBar();
      loadInto(
        c.files.map(function (f) {
          return f.id;
        }),
        true
      );
    });
    var fresh = el('button', 'ph-current-new', 'Start new');
    fresh.type = 'button';
    fresh.addEventListener('click', function () {
      clearCurrent();
    });
    acts.appendChild(use);
    acts.appendChild(fresh);
    bar.appendChild(acts);
  }

  function watchPickers() {
    // Anything chosen in any file picker becomes the document you're working on.
    // (Not on Scan: those are camera photos, not the document.)
    document.addEventListener(
      'change',
      function (e) {
        var t = e.target;
        if (
          autoLoading ||
          SCAN_PAGE ||
          !t ||
          t.tagName !== 'INPUT' ||
          t.type !== 'file' ||
          t.id === 'ph-file' ||
          !t.files ||
          !t.files.length
        )
          return;
        if (offerOpen) {
          offerOpen = false;
          currentBar();
        }
        useFiles(t.files).catch(function () {});
      },
      true
    );
    window.addEventListener('storage', function (e) {
      if (e.key === CUR_KEY) currentBar();
    });
    // Removing the file inside a tool (its trash or x button) removes it everywhere.
    document.addEventListener(
      'click',
      function (e) {
        var c = getCurrent();
        if (!c || NOT_TOOLS.test(location.pathname)) return;
        var b =
          e.target &&
          e.target.closest &&
          e.target.closest('button, [role="button"]');
        if (
          !b ||
          b.closest('#ph-current') ||
          !b.querySelector(
            '.ph-trash, .ph-x, [data-lucide="trash-2"], [data-lucide="trash"], [data-lucide="x"], .lucide-trash-2, .lucide-trash, .lucide-x'
          )
        )
          return;
        setTimeout(function () {
          var bar = document.getElementById('ph-current');
          var text = document.body.innerText.replace(
            bar ? bar.innerText : '\u0000',
            ''
          );
          var still = c.files.some(function (f) {
            return text.indexOf(f.name) !== -1;
          });
          if (!still) clearCurrent();
        }, 500);
      },
      true
    );
  }

  /** On a tool page opened without a file, offer the current document (it fits the tool). */
  function loadCurrent() {
    var c = getCurrent();
    if (
      !c ||
      SCAN_PAGE ||
      NOT_TOOLS.test(location.pathname) ||
      /[?&]ph-file=/.test(location.search)
    )
      return;
    if (
      /^\/(request-signatures|sign-request)/.test(location.pathname) &&
      location.hash === '#documents'
    )
      return;
    var tries = 0;
    (function check() {
      var input = pickerFor();
      if (!input || document.readyState !== 'complete') {
        if (tries++ < 60) setTimeout(check, 150);
        return;
      }
      var now = getCurrent();
      if (!now || now.at !== c.at) return;
      var fits = c.files.some(function (f) {
        return accepts(input, { name: f.name, type: f.type });
      });
      if (!fits) return;
      offerOpen = true;
      currentBar();
    })();
  }

  /** A plain tab title: "Compress PDF | Paperhaus" (BentoPDF sets one generic title everywhere). */
  function cleanTitle() {
    var home = /^\/(index(\.html)?)?$/.test(location.pathname);
    var h = document.querySelector('main h1, #uploader h1, h1');
    var name = h && h.textContent.replace(/\s+/g, ' ').trim();
    var want = home || !name ? 'Paperhaus' : name.slice(0, 70) + ' | Paperhaus';
    if (document.title !== want) document.title = want;
  }

  function start() {
    tabbar();
    loadCurrent();
    receive();
    searchButton();
    watchPickers();
    currentBar();
    cleanTitle();
    window.addEventListener('load', function () {
      setTimeout(cleanTitle, 300);
      setTimeout(cleanTitle, 1500);
    });
    // On any Paperhaus page, send files saved here that are not in the account yet (once a minute).
    // The home page does its own check, so it is skipped there.
    if (/^\/(index(\.html)?)?$/.test(location.pathname) || !syncCached())
      return;
    var last;
    try {
      last = Number(sessionStorage.getItem('ph-sync-check')) || 0;
      if (Date.now() - last < 60000) return;
      sessionStorage.setItem('ph-sync-check', String(Date.now()));
    } catch (e) {
      /* fine */
    }
    setTimeout(function () {
      catchUp().catch(function () {});
    }, 2500);
  }
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', start);
  else start();
})();
