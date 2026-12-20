"""Regression tests for tender OCR extraction."""
import runpy
import unittest
from pathlib import Path

from lxml import html

lines = runpy.run_path(str(Path(__file__).with_name("build-tender-library.py")))["lines"]


class TenderTableTests(unittest.TestCase):
    def test_table_cells_are_emitted_only_as_part_of_their_row(self):
        main = html.fromstring("""
            <main>
              <div class="text-line">投标分项报价表</div>
              <table>
                <tr><th><div class="text-line">项目</div></th><th>数量</th><th>备注</th></tr>
                <tr><td><div><div class="text-line">话筒</div></div></td>
                    <td><div class="text-line">2</div></td><td></td></tr>
              </table>
              <div class="text-line">合计</div>
            </main>
        """)
        self.assertEqual(list(lines(main)), ["投标分项报价表", "项目 | 数量 | 备注", "话筒 | 2 | ", "合计"])


if __name__ == "__main__":
    unittest.main()
