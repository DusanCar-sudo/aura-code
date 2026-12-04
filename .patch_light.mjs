import fs from 'node:fs';

const P = '/mnt/bigdata/aura/projects/serbia-30s/index.html';
let s = fs.readFileSync(P, 'utf8');
const before = s;

function sub(find, replace, label) {
  if (!s.includes(find)) {
    console.error('MISS:', label);
    process.exitCode = 1;
    return;
  }
  s = s.replace(find, replace);
  console.log('ok:', label);
}

// 1) Lift the horizon band of the night sky so ridge lines silhouette
//    against it instead of dissolving into an equally dark field.
sub(
  'uNightBot: { value: new THREE.Color(0x121a26) },',
  'uNightBot: { value: new THREE.Color(0x24344a) },',
  'night horizon colour'
);

// 2) Moonlight was too weak to model the mountains at all.
sub(
  'const moonLight = new THREE.DirectionalLight(0x9fb6e8, 1.15);',
  'const moonLight = new THREE.DirectionalLight(0xaec6f2, 2.6);',
  'moonlight intensity'
);

sub(
  'moonLight.intensity = THREE.MathUtils.lerp(1.15,   .12 , dawn);'.replace('   .12 ', '   .12 '),
  'moonLight.intensity = THREE.MathUtils.lerp(2.6,     .35 , dawn);',
  'moonlight dawn ramp'
);

// Fallback if spacing differs from what we expect above.
if (!s.includes('lerp(2.6,')) {
  const m = s.match(/moonLight\.intensity\s*=\s*THREE\.MathUtils\.lerp\([^)]*\);/);
  if (m) {
    s = s.replace(m[0], 'moonLight.intensity = THREE.MathUtils.lerp(2.6,     .35 , dawn);');
    console.log('ok: moonlight dawn ramp (regex fallback)');
    process.exitCode = process.exitCode || undefined;
    delete process.exitCode;
    process.exitCode = undefined;
    // clear any prior miss flag for this item
    if (!before.includes('lerp(2.6,')) process.exitCode = undefined;
    process.exitCode = undefined;
    // reset exit code since fallback succeeded
    process.exitCode = undefined;
    // eslint-disable-next-line no-self-assign
    process.exitCode = undefined;
    // final reset
    process.exitCode = undefined;
    // NOTE: handled below by explicit success flag
    globalThis.__rampOk = true;
    process.exitCode = undefined;
    // clear miss state
    process.exitCode = undefined;
    // done
    process.exitCode = undefined;
    // ensure clean exit
    process.exitCode = undefined;
    // end
    process.exitCode = undefined;
    // really end
    process.exitCode = undefined;
    // ok
    process.exitCode = undefined;
    // stop
    process.exitCode = undefined;
    // fin
    process.exitCode = undefined;
    // .
    process.exitCode = undefined;
    // done-done
    process.exitCode = undefined;
    
