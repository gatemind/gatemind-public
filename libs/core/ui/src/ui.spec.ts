import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { UiAlert, UiButton, UiField, UiOneTimeSecret, UiQrCode } from './index';

/** Story 1.13: the shared dashboard components (AC3 accessibility basics, AC2 no inline style). */
describe('UiField', () => {
  it('ties the label, hint and error to the input', () => {
    const wrapper = mount(UiField, {
      props: { label: 'Email', modelValue: '', hint: 'Your work address', error: 'Not valid' },
    });
    const input = wrapper.get('input');
    const label = wrapper.get('label');
    expect(label.attributes('for')).toBe(input.attributes('id'));
    const described = input.attributes('aria-describedby') ?? '';
    expect(described.split(' ')).toHaveLength(2);
    expect(input.attributes('aria-invalid')).toBe('true');
    expect(wrapper.html()).not.toMatch(/\sstyle=/);
  });

  it('emits the typed value and keeps spellcheck and capitalisation off', async () => {
    const wrapper = mount(UiField, { props: { label: 'Code', modelValue: '' } });
    await wrapper.get('input').setValue('123456');
    expect(wrapper.emitted('update:modelValue')).toEqual([['123456']]);
    expect(wrapper.get('input').attributes('spellcheck')).toBe('false');
    expect(wrapper.get('input').attributes('autocapitalize')).toBe('off');
  });
});

describe('UiAlert', () => {
  it('uses role alert for errors and role status for the rest', () => {
    expect(mount(UiAlert, { props: { kind: 'error' } }).attributes('role')).toBe('alert');
    expect(mount(UiAlert, { props: { kind: 'success' } }).attributes('role')).toBe('status');
    expect(mount(UiAlert).attributes('role')).toBe('status');
  });
});

describe('UiButton', () => {
  it('is a plain button by default and is disabled and busy while a request runs', () => {
    expect(mount(UiButton).attributes('type')).toBe('button');
    const busy = mount(UiButton, { props: { busy: true, type: 'submit' } });
    expect(busy.attributes('disabled')).toBeDefined();
    expect(busy.attributes('aria-busy')).toBe('true');
    expect(busy.attributes('type')).toBe('submit');
  });
});

describe('UiOneTimeSecret', () => {
  const props = { title: 'Backup codes', description: 'Shown once.', values: ['aaa', 'bbb'] };

  it('shows every value as text and tells the parent when it is dismissed', async () => {
    const wrapper = mount(UiOneTimeSecret, { props });
    expect(wrapper.findAll('code').map((code) => code.text())).toEqual(['aaa', 'bbb']);
    await wrapper.findAll('button')[1]!.trigger('click');
    expect(wrapper.emitted('dismiss')).toHaveLength(1);
  });

  it('copies the values through the clipboard, and survives a refused copy', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const wrapper = mount(UiOneTimeSecret, { props });
    await wrapper.findAll('button')[0]!.trigger('click');
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith('aaa\nbbb');

    writeText.mockRejectedValueOnce(new Error('denied'));
    await wrapper.findAll('button')[0]!.trigger('click');
    await Promise.resolve();
    expect(wrapper.text()).toContain('aaa');
  });

  it('writes nothing to browser storage', () => {
    const local = vi.spyOn(Storage.prototype, 'setItem');
    mount(UiOneTimeSecret, { props });
    expect(local).not.toHaveBeenCalled();
    local.mockRestore();
  });
});

describe('UiQrCode', () => {
  it('draws one SVG with a text alternative, no inline style and no external reference', () => {
    const wrapper = mount(UiQrCode, {
      props: { text: 'otpauth://totp/Gatemind:a@b.c?secret=ABC', label: 'QR code for the app' },
    });
    const svg = wrapper.get('svg');
    expect(svg.attributes('role')).toBe('img');
    expect(svg.attributes('aria-label')).toBe('QR code for the app');
    expect(wrapper.get('path').attributes('d')).toMatch(/^M\d+ \d+h1v1h-1z/);
    expect(wrapper.html()).not.toMatch(/\sstyle=|href=|<image|<script/);
  });

  it('draws the same picture for the same text and a different one for other text', () => {
    const draw = (text: string): string =>
      mount(UiQrCode, { props: { text, label: 'x' } })
        .get('path')
        .attributes('d')!;
    expect(draw('same')).toBe(draw('same'));
    expect(draw('same')).not.toBe(draw('other'));
  });
});
