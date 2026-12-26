/* hush — how proxy servers and their state read, shared by the popup and settings page. */
(function (root) {
  'use strict';

  const countries = new Intl.DisplayNames(undefined, { type: 'region', fallback: 'code' });
  const countryName = (code) => (code ? countries.of(code) : 'Other');

  function serverName(s) {
    // Rotating servers share one address, so the port is what tells them apart.
    const address = s.host === 'p.webshare.io' ? `rotating ${s.port}` : s.host;
    return [s.city, address].filter(Boolean).join(' · ');
  }

  /** Fill a <select> with servers grouped by country. speeds: { id: ms, or null if it didn't answer }. */
  function fillServers(select, servers, selected, speeds) {
    const groups = new Map();
    for (const s of servers) {
      const name = countryName(s.country);
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(s);
    }
    const speedOf = (s) => speeds[s.id] || (s.id in speeds ? 1e9 : 1e8);
    select.replaceChildren(...[...groups.keys()].sort().map((name) => {
      const group = document.createElement('optgroup');
      group.label = name;
      group.append(...groups.get(name).sort((a, b) => speedOf(a) - speedOf(b)).map((s) => {
        const speed = s.id in speeds ? (speeds[s.id] ? ` · ${speeds[s.id]} ms` : ' · no answer') : '';
        return new Option(serverName(s) + speed, s.id, false, s.id === selected);
      }));
      return group;
    }));
  }

  const ERRORS = {
    unreachable: "This server isn't answering, so pages won't load. Pick another one.",
    other: 'Another extension or a policy controls the proxy, so this one has no effect.',
  };

  function status(state, s) {
    if (!state.on) return { text: 'Off' };
    if (s.state === 'ok') return { text: `Sites see ${s.ip} · ${s.ms} ms` };
    if (s.state === 'error') return { text: ERRORS[s.error] || ERRORS.unreachable, error: true };
    return { text: 'Checking the server' };
  }

  root.HushProxyText = { fillServers, status, countryName };
})(globalThis);
