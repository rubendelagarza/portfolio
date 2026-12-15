/* iam-sim.js — shared helpers for the identity & access labs.
 * Shell conveniences on top of LinuxSim (environment variables, export/source, $(...) capture, `| jq`),
 * a small jq, a curl argument parser for API labs, and base64/JWT helpers.
 */
(function () {
  const { CmdError } = Lab; const tokenize = Lab.util.tokenize;
  const I = {};

  // ------------------------------------------------------------------ encoding
  I.b64 = s => btoa(unescape(encodeURIComponent(s)));
  I.unb64 = s => decodeURIComponent(escape(atob(s)));
  I.b64url = s => I.b64(s).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  I.jwt = (header, payload) => I.b64url(JSON.stringify(header)) + '.' + I.b64url(JSON.stringify(payload)) + '.' + I.b64url('sig:' + JSON.stringify(payload).length + ':' + (payload.jti || 'x')).slice(0, 86);
  I.hash = s => { let h = 2166136261; for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; } return h; };
  I.hex = (s, n) => { let out = '', x = I.hash(s); while (out.length < (n || 40)) { x = Math.imul(x ^ (x >>> 15), 2246822519) >>> 0; out += x.toString(16).padStart(8, '0'); } return out.slice(0, n || 40).toUpperCase(); };
  I.json = o => JSON.stringify(o, null, 2);

  // ------------------------------------------------------------------ environment
  I.expand = (st, s) => String(s).replace(/\$\{(\w+)\}|\$(\w+)/g, (m, a, b) => { const v = (st.env || {})[a || b]; return v === undefined ? '' : v; });

  // ------------------------------------------------------------------ jq (subset)
  function jqPath(v, filter) {
    let vals = [v]; const f = filter.trim();
    if (f === '.' || f === '') return vals;
    const re = /\.([A-Za-z_][\w]*)|\[(\d*)\]|\.\[(\d*)\]|\."([^"]+)"/g; let m, pos = 0;
    while ((m = re.exec(f))) {
      if (m.index !== pos) throw CmdError(`jq: error: syntax error, unexpected INVALID_CHARACTER near "${f.slice(pos)}"\njq: 1 compile error`);
      pos = re.lastIndex; const key = m[1] || m[4]; const idx = m[2] !== undefined ? m[2] : m[3];
      const next = [];
      for (const x of vals) {
        if (key !== undefined) { if (x === null || x === undefined) { next.push(null); continue; } if (typeof x !== 'object' || Array.isArray(x)) throw CmdError(`jq: error (at <stdin>:0): Cannot index ${Array.isArray(x) ? 'array' : typeof x} with "${key}"`); next.push(x[key] === undefined ? null : x[key]); }
        else if (idx === '') { if (Array.isArray(x)) next.push(...x); else if (x && typeof x === 'object') next.push(...Object.values(x)); else throw CmdError(`jq: error (at <stdin>:0): Cannot iterate over ${x === null ? 'null' : typeof x}`); }
        else next.push(Array.isArray(x) ? (x[+idx] === undefined ? null : x[+idx]) : null);
      }
      vals = next;
    }
    if (pos !== f.length) throw CmdError(`jq: error: syntax error near "${f.slice(pos)}"\njq: 1 compile error`);
    return vals;
  }
  I.jq = (input, args) => {
    const raw = args.includes('-r'), compact = args.includes('-c');
    const filter = args.filter(a => !/^-[rcM]+$/.test(a))[0] || '.';
    let data; try { data = JSON.parse(input); } catch (e) { throw CmdError('jq: error (at <stdin>:1): Cannot parse the input as JSON (is the command before the pipe printing an error?)'); }
    let out = [];
    for (const stage of filter.split('|').map(s => s.trim())) {
      if (stage === 'length') { out = (out.length ? out : [data]).map(x => Array.isArray(x) || typeof x === 'string' ? x.length : x && typeof x === 'object' ? Object.keys(x).length : 0); data = undefined; continue; }
      const src = data !== undefined ? [data] : out; out = []; for (const s of src) out.push(...jqPath(s, stage)); data = undefined;
    }
    if (data !== undefined) out = [data];
    return out.map(x => raw && typeof x === 'string' ? x : compact ? JSON.stringify(x) : JSON.stringify(x, null, 2)).join('\n');
  };

  // ------------------------------------------------------------------ shell layer
  /** Adds export/source/env/unset/jq and $VAR expansion to a LinuxSim lab. opts.onRaw(st, line) sees each line before expansion. */
  I.shell = (lab, opts) => {
    opts = opts || {};
    const S = () => lab.state;
    const capture = line => { const r = lab._run(line); const t = r === null || r === undefined ? '' : typeof r === 'string' ? r : (r.text || ''); if (r && r.cls === 'err') throw CmdError(t); return t; };
    if (!lab.__iamWrapped) {
      const orig = lab._run.bind(lab);
      lab._run = line => { const st = S(); if (opts.onRaw) opts.onRaw(st, line); if (/^\s*(export\s+)?\w+=\$\(/.test(line)) return orig(line); return orig(I.expand(st, line)); };
      lab.__iamWrapped = true;
    }
    const setVar = (name, val) => { const st = S(); st.env = st.env || {}; st.env[name] = val; };
    const assign = (line) => {
      const m = line.match(/^\s*(?:export\s+)?(\w+)=\$\((.*)\)\s*$/s);
      if (!m) return null;
      setVar(m[1], capture(m[2]).trim()); return '';
    };
    lab.o.bashPipe = (line) => {
      const a = assign(line); if (a !== null) return a;
      const segs = []; let cur = '', q = null, depth = 0;
      for (const c of line) { if (q) { if (c === q) q = null; cur += c; continue; } if (c === '"' || c === "'") { q = c; cur += c; continue; } if (c === '(') depth++; if (c === ')') depth--; if (c === '|' && !depth) { segs.push(cur.trim()); cur = ''; continue; } cur += c; }
      segs.push(cur.trim());
      let text = capture(segs[0]);
      for (const seg of segs.slice(1)) {
        const t = tokenize(seg);
        if (t[0] === 'jq') text = I.jq(text, t.slice(1));
        else if (t[0] === 'grep') { const pat = t.filter(x => !x.startsWith('-'))[1] || ''; const inv = t.includes('-v'), ic = t.includes('-i'); text = text.split('\n').filter(l => (ic ? l.toLowerCase().includes(pat.toLowerCase()) : l.includes(pat)) !== inv).join('\n'); }
        else if (t[0] === 'head') { const n = +(t.find(x => /^-\d+$/.test(x)) || '-10').slice(1); text = text.split('\n').slice(0, n).join('\n'); }
        else if (t[0] === 'xmllint') text = I.xmlFormat(text);
        else if (opts.stdinCmds && opts.stdinCmds.includes(t[0])) { const st = S(); st.__stdin = text; try { text = capture(seg); } finally { st.__stdin = null; } }
        else throw CmdError(`Pipes into '${t[0]}' aren't supported here: use | jq, | grep, | head${opts.stdinCmds ? ', | ' + opts.stdinCmds.join(', | ') : ''} or | xmllint --format -.`);
      }
      return text;
    };
    return {
      export: { raw: true, desc: 'Set an environment variable: export NAME=value (or NAME=$(command))', run: a => { const st = S(); if (!a._pos.length) return Object.entries(st.env || {}).map(([k, v]) => `declare -x ${k}="${v}"`).join('\n'); const line = a._pos.join(' '); const r = assign('export ' + line); if (r !== null) return r; for (const t of a._pos) { const m = t.match(/^(\w+)=(.*)$/s); if (!m) throw CmdError(`bash: export: \`${t}': not a valid identifier`); setVar(m[1], m[2]); } return ''; } },
      source: { raw: true, aliases: ['.'], desc: 'Load variables from a file: source FILE', run: a => { const st = S(); const p = LinuxSim.norm(a._pos[0] || '', st.cwd, opts.home); const n = st.fs[p]; if (!a._pos[0]) throw CmdError('bash: source: filename argument required'); if (!n || n.t !== 'f') throw CmdError(`bash: ${a._pos[0]}: No such file or directory`); const env = LinuxSim.readEnvFile(n.c); Object.entries(env).forEach(([k, v]) => setVar(k, v)); if (opts.onSource) opts.onSource(st, p, env); return ''; } },
      env: { raw: true, aliases: ['printenv'], desc: 'Show environment variables', run: a => { const st = S(); const e = Object.assign({ HOME: opts.home, USER: opts.user, SHELL: '/bin/bash', LANG: 'C.UTF-8' }, st.env || {}); if (a._pos[0]) return e[a._pos[0]] || ''; return Object.entries(e).map(([k, v]) => `${k}=${v}`).join('\n'); } },
      envsubst: { raw: true, desc: 'Replace $VARS in a file with their values: envsubst < FILE', run: a => { const st = S(); const f = a._pos.filter(x => x !== '<')[0]; if (!f) throw CmdError('envsubst reads a file here: envsubst < FILE'); const n = st.fs[LinuxSim.norm(f, st.cwd, opts.home)]; if (!n || n.t !== 'f') throw CmdError(`bash: ${f}: No such file or directory`); return n.c.replace(/\$\{(\w+)\}|\$(\w+)/g, (m, x, y) => { const v = (st.env || {})[x || y]; return v === undefined ? '' : v; }); } },
      xmllint: { raw: true, desc: 'Pretty-print XML: xmllint --format FILE (or ... | xmllint --format -)', run: a => { const st = S(); const f = a._pos.filter(x => !x.startsWith('-'))[0]; if (!f) throw CmdError('Usage: xmllint --format FILE   (or pipe into: | xmllint --format -)'); const n = st.fs[LinuxSim.norm(f, st.cwd, opts.home)]; if (!n || n.t !== 'f') throw CmdError(`warning: failed to load external entity "${f}"`); return I.xmlFormat(n.c); } },
      unset: { raw: true, desc: 'Remove an environment variable', run: a => { const st = S(); a._pos.forEach(k => { if (st.env) delete st.env[k]; }); return ''; } },
      jq: { raw: true, desc: 'JSON processor (use it after a pipe: curl ... | jq .)', run: a => { const st = S(); const f = a._pos.filter(x => !x.startsWith('-')); if (f.length < 2) throw CmdError('jq reads the output of another command here: curl ... | jq .  (or: jq . FILE)'); const p = LinuxSim.norm(f[1], st.cwd, opts.home); const n = st.fs[p]; if (!n) throw CmdError(`jq: error: Could not open ${f[1]}: No such file or directory`); return I.jq(n.c, a._pos.filter(x => x !== f[1])); } }
    };
  };

  // ------------------------------------------------------------------ curl
  /** Parse curl tokens. Returns {method, url, headers, data, user, include, fail}. readFile(path) -> text for -d @file. */
  I.parseCurl = (toks, readFile) => {
    const r = { method: null, url: null, headers: {}, data: null, user: null, include: false, get: false, urlenc: [] };
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      if (t === '-X' || t === '--request') r.method = (toks[++i] || '').toUpperCase();
      else if (/^-X[A-Z]+$/.test(t)) r.method = t.slice(2);
      else if (t === '-H' || t === '--header') { const h = toks[++i] || ''; const k = h.indexOf(':'); if (k > 0) r.headers[h.slice(0, k).trim().toLowerCase()] = h.slice(k + 1).trim(); }
      else if (t === '-d' || t === '--data' || t === '--data-raw' || t === '--data-binary') { let d = toks[++i] || ''; if (d === '@-') d = readFile('-'); else if (d.startsWith('@') && t !== '--data-raw') d = readFile(d.slice(1)); r.data = r.data === null ? d : r.data + '&' + d; }
      else if (t === '--data-urlencode') r.urlenc.push(toks[++i] || '');
      else if (t === '-u' || t === '--user') r.user = toks[++i] || '';
      else if (t === '-G' || t === '--get') r.get = true;
      else if (t === '-i' || t === '--include') r.include = true;
      else if (t === '-o' || t === '-w' || t === '--write-out' || t === '-m' || t === '--max-time') i++;
      else if (t === '--cacert') r.cacert = toks[++i] || '';
      else if (t === '-k' || t === '--insecure') { r.insecure = true; }
      else if (/^-[sSfkLv]+$/.test(t)) { if (t.includes('k')) r.insecure = true; }
      else if (t === '--silent' || t === '--fail' || t === '--compressed') { /* ignored */ }
      else if (t.startsWith('-')) throw CmdError(`curl: option ${t}: is unknown in this simulation\ncurl: try 'curl --help' for more information`);
      else r.url = t;
    }
    if (!r.url) throw CmdError('curl: no URL specified!\ncurl: try \'curl --help\' for more information');
    if (r.get || r.urlenc.length) { const extra = r.urlenc.map(x => { const k = x.indexOf('='); return k > 0 ? x.slice(0, k) + '=' + encodeURIComponent(x.slice(k + 1)) : encodeURIComponent(x); }); if (r.get && r.data) extra.unshift(r.data); if (r.get) { r.data = null; } if (extra.length) r.url += (r.url.includes('?') ? '&' : '?') + extra.join('&'); }
    if (!r.method) r.method = r.data !== null ? 'POST' : 'GET';
    return r;
  };
  I.xmlFormat = xml => {
    const src = String(xml).trim(); if (!src.startsWith('<')) throw CmdError('-:1: parser error : Start tag expected, \'<\' not found');
    const toks = src.replace(/>\s+</g, '><').match(/<[^>]+>|[^<]+/g) || []; let d = 0; const out = [];
    for (let i = 0; i < toks.length; i++) { const t = toks[i];
      if (/^<\?/.test(t)) { out.push(t); continue; }
      if (/^<\//.test(t)) { d--; out.push('  '.repeat(Math.max(d, 0)) + t); continue; }
      if (/\/>$/.test(t)) { out.push('  '.repeat(d) + t); continue; }
      if (/^</.test(t)) { if (toks[i + 1] && !/^</.test(toks[i + 1]) && toks[i + 2] && /^<\//.test(toks[i + 2])) { out.push('  '.repeat(d) + t + toks[i + 1] + toks[i + 2]); i += 2; continue; } out.push('  '.repeat(d) + t); d++; continue; }
      out.push('  '.repeat(d) + t.trim()); }
    return (/^<\?xml/.test(out[0]) ? '' : '<?xml version="1.0" encoding="UTF-8"?>\n') + out.join('\n');
  };
  I.form = s => { const o = {}; String(s || '').split('&').filter(Boolean).forEach(p => { const k = p.indexOf('='); const key = decodeURIComponent((k < 0 ? p : p.slice(0, k)).replace(/\+/g, ' ')); o[key] = k < 0 ? '' : decodeURIComponent(p.slice(k + 1).replace(/\+/g, ' ')); }); return o; };

  window.IamSim = I;
})();
