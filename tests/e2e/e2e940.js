// @title 9.4.0: custom sites
// 9.4.0: custom sites
const BASE = 'http://127.0.0.1:3998', NB = 'http://127.0.0.1:8099';
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 900)}`); } };
async function api(path, { method = 'GET', token, body } = {}) { const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); let d = {}; try { d = await r.json(); } catch (_) {} return { status: r.status, data: d }; }
const nbLog = async () => (await fetch(NB + '/__log').then((r) => r.json()));
const writes = (log) => log.filter((l) => /^(POST|PATCH|PUT|DELETE) \/api\//.test(l));
(async () => {
  try {
    const token = (await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })).data.token;
    await api('/api/netbox/config', { method: 'POST', token, body: { url: NB, token: 'nb-test-token', autoSyncEnabled: false } });
    await api('/api/sites', { method: 'POST', token, body: { id: 'site-hq', name: 'HQ', createdAt: Date.now(), netboxSiteSlug: 'hq', netboxSiteId: 7 } });
    await api('/api/netbox/sync-site/site-hq', { method: 'POST', token });
    await api('/api/users', { method: 'POST', token, body: { username: 'viewer1', password: 'view1234', role: 'viewer' } });
    const vtok = (await api('/api/auth/login', { method: 'POST', body: { username: 'viewer1', password: 'view1234' } })).data.token;
    const hqNodesBefore = (await api('/api/nodes', { token })).data.filter((n) => n.siteId === 'site-hq');
    const hqLinksBefore = (await api('/api/links', { token })).data.filter((l) => l.siteId === 'site-hq');
    const w0 = writes(await nbLog()).length;

    const cs = await api('/api/sites', { method: 'POST', token, body: { id: 'site-c', name: 'My view', createdAt: Date.now(), kind: 'custom', netboxSiteId: 7, netboxSiteSlug: 'hq' } });
    ok('custom site created, never linked to a NetBox site', cs.data.site?.kind === 'custom' && cs.data.site.netboxSiteId === null && cs.data.site.netboxSiteSlug === '', cs.data);
    const normal = await api('/api/sites', { method: 'POST', token, body: { id: 'site-n', name: 'Plain', createdAt: Date.now() } });
    ok('normal site keeps kind empty', normal.data.site?.kind === '', normal.data);

    let s = await api('/api/sites/site-c/custom/search?q=sw', { token: vtok });
    ok('search is admin only', s.status === 403, s.status);
    s = await api('/api/sites/site-n/custom/search?q=sw', { token });
    ok('search refused on a normal site', s.status === 400 && /not a custom site/.test(s.data.error), s.data);
    s = await api('/api/sites/site-c/custom/search?q=acc', { token });
    ok('search covers every NetBox site (ACC-FL2-01 in HQ and in Branch)', s.status === 200 && s.data.devices.length === 2 && s.data.devices.map((d) => d.site).sort().join() === 'Branch,HQ', s.data);
    s = await api('/api/sites/site-c/custom/search?q=a', { token });
    ok('one letter: no search', s.data.devices?.length === 0, s.data);

    let add = await api('/api/sites/site-c/custom/devices', { method: 'POST', token, body: { deviceIds: [601, 201, 603, 99999], x: 400, y: 300 } });
    const names = add.data.added?.map((n) => n.name);
    ok('devices added from two sites; same name made unique with its site', add.status === 200 && names.includes('BR-SW-01') && names.includes('ACC-FL2-01') && names.includes('ACC-FL2-01 (Branch)'), add.data);
    ok('missing device reported, not added', add.data.skipped?.some((x) => x.id === 99999 && /not found/.test(x.reason)), add.data.skipped);
    const br = add.data.added.find((n) => n.netboxDeviceId === 601);
    ok('node keeps NetBox fields and its NetBox site', br.netboxSiteName === 'Branch' && br.netboxModel && br.type && /\/dcim\/devices\/601\/$/.test(br.url) && br.origin === 'custom', br);
    const pos = add.data.added.map((n) => `${n.x},${n.y}`);
    ok('devices placed on free spots', new Set(pos).size === pos.length, pos);
    add = await api('/api/sites/site-c/custom/devices', { method: 'POST', token, body: { deviceIds: [601] } });
    ok('adding twice is skipped', add.data.added.length === 0 && /already/.test(add.data.skipped[0].reason), add.data);

    let con = await api(`/api/sites/site-c/custom/nodes/${br.id}/connections`, { token });
    const rows = con.data.rows || [];
    const lag = rows.find((r) => r.type === 'port-channel'), plain = rows.find((r) => r.cableIds.join() === '7003'), panel = rows.find((r) => r.cableIds.join() === '7004');
    ok('LAG members to the same device form one Port-Channel row', lag && lag.label === 'Port-channel1' && lag.localPorts.join() === 'GigabitEthernet0/1,GigabitEthernet0/2' && lag.peerPorts.join() === 'Ethernet1/1,Ethernet1/2' && lag.peer.name === 'N9K-CORE-01' && lag.capacity === '2G', lag);
    ok('plain cable row with the far port and device site', plain && plain.peer.name === 'DIST-B1-01' && plain.peer.site === 'HQ' && plain.peerPorts[0] === 'GigabitEthernet1/0/2' && plain.capacity === '1G', plain);
    ok('patch-panel path resolved to the far device', panel && panel.peer.name === 'BR-RTR-01' && panel.via === 'patch panel', panel);
    ok('uncabled interface not listed; nothing on canvas yet', rows.length === 3 && rows.every((r) => !r.onCanvas && !r.peer.nodeId), rows.map((r) => r.key));
    const rtr = (await api('/api/sites/site-c/custom/devices', { method: 'POST', token, body: { deviceIds: [602] } })).data.added[0];
    let con2 = await api(`/api/sites/site-c/custom/nodes/${rtr.id}/connections`, { token });
    ok('circuit is listed apart, not addable', con2.data.other?.some((o) => o.what === 'circuit' && o.port === 'ge-0/0/1'), con2.data);
    con = await api(`/api/sites/site-c/custom/nodes/${br.id}/connections`, { token });
    ok('peer already on the canvas is flagged', con.data.rows.find((r) => r.key === panel.key).peer.nodeId === rtr.id);

    const ac = await api(`/api/sites/site-c/custom/nodes/${br.id}/connections`, { method: 'POST', token, body: { keys: [lag.key, panel.key] } });
    ok('connections added: N9K created, router reused', ac.status === 200 && ac.data.nodes.length === 1 && ac.data.nodes[0].name === 'N9K-CORE-01' && ac.data.links.length === 2, ac.data);
    const pcl = ac.data.links.find((l) => l.type === 'port-channel');
    ok('Port-Channel link keeps cables, members and label', pcl && pcl.netboxCableIds === '7001,7002' && pcl.sourceMemberPorts === 'GigabitEthernet0/1, GigabitEthernet0/2' && pcl.label === 'Port-channel1' && pcl.dashStyle === 'solid', pcl);
    con = await api(`/api/sites/site-c/custom/nodes/${br.id}/connections`, { token });
    ok('added rows now on the canvas', con.data.rows.filter((r) => r.onCanvas).length === 2 && !con.data.rows.find((r) => r.key === plain.key).onCanvas, con.data.rows.map((r) => [r.key, r.onCanvas]));
    const again = await api(`/api/sites/site-c/custom/nodes/${br.id}/connections`, { method: 'POST', token, body: { keys: [lag.key] } });
    ok('adding the same connection again is skipped', again.data.links.length === 0 && /already/.test(again.data.skipped[0].reason), again.data);

    // manual link between two NetBox devices with ports: never a cable in NetBox
    const acc = add.data && (await api('/api/nodes', { token })).data.find((n) => n.siteId === 'site-c' && n.netboxDeviceId === 201);
    const ml = await api('/api/links', { method: 'POST', token, body: { id: 'ml1', siteId: 'site-c', sourceId: br.id, targetId: acc.id, sourcePort: 'GigabitEthernet0/5', targetPort: 'GigabitEthernet0/24' } });
    ok('manual link: no NetBox cable, drawn dashed', ml.status === 200 && ml.data.netboxSync?.reason === 'custom_site' && !ml.data.netboxCableId, ml.data);
    const mlRow = (await api('/api/links', { token })).data.find((l) => l.id === 'ml1');
    ok('manual link stored dashed', mlRow.dashStyle === 'dashed', mlRow);
    const up = await api('/api/links/ml1', { method: 'PUT', token, body: { sourcePort: 'GigabitEthernet0/5', targetPort: 'GigabitEthernet0/24', dashStyle: 'solid' } });
    ok('editing a link: no NetBox', up.data.netboxSync?.reason === 'custom_site', up.data);
    const del = await api(`/api/links/${pcl.id}`, { method: 'DELETE', token });
    ok('deleting a NetBox-backed link: cable stays in NetBox', del.data.netboxSync?.reason === 'custom_site', del.data);
    const reg = await api('/api/nodes', { method: 'POST', token, body: { id: 'nx', siteId: 'site-c', type: 'switch_l2', name: 'NEW-SW', x: 10, y: 10, createInNetbox: { enabled: true, netboxSiteId: 7, roleId: 1, deviceTypeId: 1 } } });
    ok('registering a device in NetBox is refused in a custom site', reg.status === 400 && /never writes to NetBox/.test(reg.data.error), reg.data);
    const dup = await api('/api/nodes', { method: 'POST', token, body: { id: 'nx2', siteId: 'site-c', type: 'switch_l2', name: 'SRX-EDGE-01', x: 10, y: 10 } });
    ok('manual device with a NetBox name points to Add from NetBox', dup.status === 409 && /Add from NetBox/.test(dup.data.error), dup.data);
    const cloud = await api('/api/nodes', { method: 'POST', token, body: { id: 'isp1', siteId: 'site-c', type: 'cloud', name: 'ISP-A', x: 50, y: 50 } });
    ok('manual device allowed', cloud.status === 200, cloud.data);

    // delete a node in the custom site: HQ untouched, no NetBox sync
    const n9kC = ac.data.nodes[0];
    const dn = await api(`/api/nodes/${n9kC.id}`, { method: 'DELETE', token });
    ok('deleting a custom node: only that node, no site sync', dn.status === 200 && dn.data.deletedNodeIds.length === 1 && dn.data.syncedSites.length === 0, dn.data);
    const hqNodesMid = (await api('/api/nodes', { token })).data.filter((n) => n.siteId === 'site-hq');
    ok('HQ nodes untouched', hqNodesMid.length === hqNodesBefore.length, [hqNodesBefore.length, hqNodesMid.length]);

    // refresh: rename in NetBox follows; deleted cable is marked, not removed; comes back
    await fetch(`${NB}/__rename?id=602&name=BR-RTR-01A&serial=BRRT0001`);
    await fetch(`${NB}/__delcable?id=7004`, { headers: { Authorization: 'Token nb-test-token' } });
    const rf = await api('/api/netbox/sync-site/site-c', { method: 'POST', token });
    const rtrNow = rf.data.nodes?.find((n) => n.netboxDeviceId === 602);
    const panelLink = rf.data.links?.find((l) => l.netboxCableIds === '7004');
    ok('Sync on a custom site = read-only refresh; rename followed', rf.status === 200 && rf.data.custom && rtrNow.name === 'BR-RTR-01A', rf.data);
    ok('cable gone from NetBox: link marked, kept', panelLink && panelLink.missingSince > 0 && rf.data.missingLinks === 1, panelLink);
    ok('manual link not touched by refresh', rf.data.links.find((l) => l.id === 'ml1') && !rf.data.links.find((l) => l.id === 'ml1').missingSince);
    const st = (await api('/api/sites/sync-status?siteId=site-c', { token })).data;
    ok('site sync status recorded for the custom site', st.ok && st.trigger === 'manual', st);
    await fetch(`${NB}/__cable?a=${(await fetch(NB + '/__state').then((r) => r.json())).ifaces.find((i) => i.device.id === 602 && i.name === 'ge-0/0/0').id}&b=${(await fetch(NB + '/__state').then((r) => r.json())).ifaces.find((i) => i.device.id === 601 && i.name === 'GigabitEthernet0/4').id}`);
    // re-cabled with a new id: the old id stays missing (correct: it is a different cable now)
    const rn = await api(`/api/netbox/sync-node/${rtr.id}`, { method: 'POST', token });
    ok('Refresh from NetBox on a custom node works', rn.status === 200 && rn.data.node?.id === rtr.id, rn.data);

    const sch = (await api('/api/discovery/schedules', { token })).data;
    ok('custom sites have no schedule', !sch.schedules.some((x) => x.siteId === 'site-c'), sch.schedules?.map((x) => x.siteId));
    const sp = await api('/api/discovery/schedules/site-c', { method: 'PUT', token, body: { enabled: true, mode: 'daily', time: '02:00' } });
    ok('schedule for a custom site refused', sp.status === 404, sp);

    // auto loop refreshes custom sites (throttled) without errors
    await api('/api/netbox/config', { method: 'POST', token, body: { url: NB, token: 'nb-test-token', autoSyncEnabled: true, syncIntervalSec: 5 } });
    await new Promise((r) => setTimeout(r, 52000));
    const st2 = (await api('/api/sites/sync-status?siteId=site-c', { token })).data;
    ok('background loop refreshed the custom site', st2.trigger === 'auto' && st2.ok, st2);
    await api('/api/netbox/config', { method: 'POST', token, body: { url: NB, token: 'nb-test-token', autoSyncEnabled: false } });

    // delete the custom site: HQ intact
    const ds = await api('/api/sites/site-c', { method: 'DELETE', token });
    const hqNodesAfter = (await api('/api/nodes', { token })).data.filter((n) => n.siteId === 'site-hq');
    const hqLinksAfter = (await api('/api/links', { token })).data.filter((l) => l.siteId === 'site-hq');
    ok('deleting the custom site leaves other sites alone', ds.status === 200 && ds.data.deletedNodeIds.length === 0 && hqNodesAfter.length === hqNodesBefore.length && hqLinksAfter.length === hqLinksBefore.length, { ds: ds.data, a: hqNodesAfter.length, b: hqNodesBefore.length });

    const w = writes(await nbLog()).slice(w0);
    ok('NOT ONE write reached NetBox during all of this', w.length === 0, w);
  } catch (e) { fail++; console.log('ERROR', e); }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
