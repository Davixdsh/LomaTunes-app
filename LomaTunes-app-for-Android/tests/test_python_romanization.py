"""Real offline converters, not mocked romanization results."""
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('romanization_under_test', Path(__file__).resolve().parents[2] / 'shared/python/ytdlp/romanization.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class RomanizationTests(unittest.TestCase):
    def test_korean(self):
        result = module.romanize_lines(['안녕하세요', '', 'Hello 세계'], 'ko')
        self.assertTrue(result['success'], result)
        self.assertEqual(len(result['lines']), 3)
        self.assertEqual(result['lines'][1], '')
        self.assertIn('annyeong', result['lines'][0])
        self.assertIn('Hello', result['lines'][2])

    def test_japanese_auto(self):
        result = module.romanize_lines(['こんにちは世界'])
        self.assertTrue(result['success'], result)
        self.assertEqual(result['language'], 'ja')
        self.assertIn('sekai', result['lines'][0])

    def test_chinese_and_language_override(self):
        chinese = module.romanize_lines(['你好世界'])
        japanese = module.romanize_lines(['世界'], 'ja')
        self.assertEqual(chinese['lines'], ['ni hao shi jie'])
        self.assertEqual(japanese['lines'], ['sekai'])

    def test_latin_unchanged(self):
        self.assertEqual(module.romanize_lines(['Olá, mundo!'])['lines'], ['Olá, mundo!'])

    def test_other_writing_system(self):
        result = module.romanize_lines(['Привет мир'])
        self.assertTrue(result['success'], result)
        self.assertEqual(result['lines'], ['Privet mir'])

    def test_invalid_or_excessive_input(self):
        for lines in (None, [None], ['line'] * 2001, ['a' * 80001]):
            self.assertFalse(module.romanize_lines(lines)['success'])


if __name__ == '__main__':
    unittest.main()
