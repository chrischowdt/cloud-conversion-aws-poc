import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PUBLISH_OVERRIDES, parseOverrideCell, parsePublishOverride } from './decision-states.ts';

describe('parsePublishOverride', () => {
  it('maps each dropdown value to its override', () => {
    assert.equal(parsePublishOverride('Publish per resource'), 'per-resource');
    assert.equal(parsePublishOverride('Publish without entity'), 'without-entity');
  });

  it('tolerates case, surrounding space and trailing punctuation', () => {
    assert.equal(parsePublishOverride('  publish WITHOUT entity. '), 'without-entity');
    assert.equal(parsePublishOverride('PUBLISH PER RESOURCE;'), 'per-resource');
  });

  it('treats an empty or missing cell as no override', () => {
    assert.equal(parsePublishOverride(''), undefined);
    assert.equal(parsePublishOverride('   '), undefined);
    assert.equal(parsePublishOverride(undefined), undefined);
  });

  it('flags anything else as invalid rather than guessing', () => {
    assert.equal(parsePublishOverride('yes'), 'invalid');
    assert.equal(parsePublishOverride('Publish per'), 'invalid');
    assert.equal(parsePublishOverride('constructor'), 'invalid');
  });

  it('accepts every value the dropdown offers', () => {
    for (const v of PUBLISH_OVERRIDES) {
      assert.notEqual(parsePublishOverride(v), 'invalid', v);
      assert.notEqual(parseOverrideCell(v), undefined, v);
    }
  });

  it('reads only the entity part of an owner-change value', () => {
    assert.equal(parsePublishOverride('Owner change reviewed'), undefined);
    assert.equal(parsePublishOverride('Owner change reviewed + Publish without entity'), 'without-entity');
    assert.equal(parsePublishOverride('owner change reviewed + publish per resource'), 'per-resource');
  });
});

describe('parseOverrideCell', () => {
  it('reads all five values, case and trailing punctuation tolerated', () => {
    assert.deepEqual(parseOverrideCell('owner change reviewed + publish per resource.'), {
      entity: 'per-resource',
      ownerChangeReviewed: true,
      text: 'Owner change reviewed + Publish per resource',
    });
    assert.deepEqual(parseOverrideCell('Owner change reviewed + Publish without entity'), {
      entity: 'without-entity',
      ownerChangeReviewed: true,
      text: 'Owner change reviewed + Publish without entity',
    });
    assert.deepEqual(parseOverrideCell(' Owner change reviewed '), { entity: undefined, ownerChangeReviewed: true, text: 'Owner change reviewed' });
    assert.deepEqual(parseOverrideCell('Publish per resource'), { entity: 'per-resource', ownerChangeReviewed: false, text: 'Publish per resource' });
    assert.deepEqual(parseOverrideCell('PUBLISH WITHOUT ENTITY;'), { entity: 'without-entity', ownerChangeReviewed: false, text: 'Publish without entity' });
  });

  it('is undefined for an empty cell and invalid for anything off the list', () => {
    assert.equal(parseOverrideCell(''), undefined);
    assert.equal(parseOverrideCell(undefined), undefined);
    assert.equal(parseOverrideCell('Publish everything'), 'invalid');
    assert.equal(parseOverrideCell('Owner change'), 'invalid');
    assert.equal(parseOverrideCell('toString'), 'invalid');
  });

  it('the dropdown offers exactly the five values', () => {
    assert.deepEqual([...PUBLISH_OVERRIDES], [
      'Publish per resource',
      'Publish without entity',
      'Owner change reviewed',
      'Owner change reviewed + Publish per resource',
      'Owner change reviewed + Publish without entity',
    ]);
  });
});
