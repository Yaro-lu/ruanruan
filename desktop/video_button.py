"""Run inside the existing isolated vision container. Return a point, never click."""
import json
import sys
import cv2
import numpy as np


def locate(screen, cover, width, height):
    # The Linux client's download arrow is a white stem above a triangle.
    # A play button, thumbnail alone, or an outgoing bubble is not eligible.
    if screen is None or cover is None or width < 800 or height < 600:
        return None
    area = screen[81:height-140, 369:width-60]
    mask = np.zeros((20, 20), np.uint8)
    mask[2:10, 9:11] = 255
    for i in range(5):
        mask[10+i, 5+i:15-i] = 255
    scores = cv2.matchTemplate(cv2.inRange(area, (235,235,235), (255,255,255)),
                               mask, cv2.TM_CCOEFF_NORMED)
    hits = np.argwhere((scores > .82) & (scores == cv2.dilate(scores,np.ones((5,5),np.uint8))))
    if len(hits) != 1:
        return None
    y, x = map(int, hits[0]+10)
    h, w = cover.shape[:2]
    # Compare the actual cover around that control, excluding the overlay
    # and duration. Reject blank, ambiguous or partly off-screen thumbnails.
    for edge in (247, 246, 248, 245, 244, 240, 220, 200, 180, 160, max(h,w)):
        if edge > 300:
            continue
        a, b = round(edge*w/max(w,h)), round(edge*h/max(w,h))
        if min(a,b)<68 or abs(x-a/2-2)>4:
            continue
        ref = cv2.resize(cover,(a,b),interpolation=cv2.INTER_AREA)
        yy, xx = np.ogrid[:b,:a]
        region = ((yy-b/2)**2+(xx-a/2)**2>23**2) & (yy>5) & (yy<b-26) & (xx>5) & (xx<a-6)
        if ref[region].std(axis=0).max()<7:
            continue
        for top in range(y-b//2-2,y-b//2+3):
            if top<0 or top+b>len(area):
                continue
            sample=area[top:top+b,2:2+a]
            if np.mean(cv2.absdiff(ref,sample)[region]) < 10:
                return [369+x,81+y]
    return None


if __name__ == '__main__':
    cv2.setNumThreads(1)
    print(json.dumps(locate(cv2.imread('/exchange/desktop.png'),cv2.imread(sys.argv[1]),
                            int(sys.argv[2]),int(sys.argv[3]))))
