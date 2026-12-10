'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkRule, containsTarget, findRestriction, normalize } = require('../src/rules');

test('词语判定统一处理空格、标点与大小写', () => {
  assert.equal(normalize('  ［夏天］AbC！'), '夏天abc');
  assert.equal(containsTarget('这里有一只　猫。', '一只猫'), true);
  assert.equal(containsTarget('家里常见的宠物', '小猫'), false);
  assert.equal(containsTarget('任何内容', '！'), false);
});

test('限制卡拒绝超过五个字的描述', () => {
  const rule = findRestriction('short5');
  assert.equal(checkRule(rule, '一个，红苹果'), true);
  assert.equal(checkRule(rule, '一个大的苹果'), false);
});
