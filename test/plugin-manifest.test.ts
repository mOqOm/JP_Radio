import fs from 'fs';

const readJson = (file: string): any => JSON.parse(fs.readFileSync(file, 'utf8'));

describe('volumio-plugin.json', () => {
  it('Volumioが読むpackage.jsonと同じ値になっている', () => {
    const manifest = readJson('volumio-plugin.json');
    const { name, version, description, license, engines, volumio_info: info } = readJson('package.json');
    expect({
      id: name, version, description, license, volumio: engines.volumio, type: info.plugin_type, function: info.function,
      title: info.prettyName, icon: info.icon, changelog: info.changelog, arch: info.architectures,
    }).toEqual({
      id: manifest.id, version: manifest.version, description: manifest.description, license: manifest.license,
      volumio: manifest.engines.volumio, type: manifest.type, function: manifest.function,
      title: manifest.title, icon: manifest.icon, changelog: manifest.changelog, arch: manifest.arch,
    });
    expect(info.details).toBe(manifest.description);
  });
});
